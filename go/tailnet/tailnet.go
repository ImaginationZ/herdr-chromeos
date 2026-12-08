// Package tailnet is the app's own tailnet device (PLAN.md, *After M5:
// networks*; docs/spike-networks.md): Tailscale's node as cmd/tsconnect's
// wasm builds one (tailscale.com/cmd/tsconnect/wasm, BSD-3; this follows its
// newIPN), a userspace WireGuard engine, gVisor's netstack and an ipnlocal
// backend, with no TUN, no LocalAPI socket and no log upload. In js/wasm,
// control is Noise over a WebSocket and peers are reached through DERP over
// WebSocket; there is no UDP.
//
// For the app it does what Tailscale does on a laptop: once the device is up,
// a tailnet address or a MagicDNS name is reached through the tailnet (Dial),
// and anything else as before. The node's keys and prefs are in a Store the
// caller keeps (the app's IndexedDB, with the device key).
//
// The same code builds natively, for the tests.
package tailnet

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/control/controlclient"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnauth"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsaddr"
	"tailscale.com/net/tsdial"
	"tailscale.com/tsd"
	"tailscale.com/types/logger"
	"tailscale.com/types/logid"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"
)

// DefaultHostname is the device's name in the tailnet unless `up` names another.
const DefaultHostname = "herdr-chromeos"

// Options are what `tailscale up` sets.
type Options struct {
	AuthKey    string // used only while the device has not joined
	Hostname   string // "": DefaultHostname, or the name it had
	ControlURL string // "": Tailscale's own coordination server
}

// Device is the app's one tailnet device. Its node starts on the first Up,
// or at Resume when the store holds a device that was up.
type Device struct {
	store *Store
	logf  logger.Logf

	mu   sync.Mutex
	node *node
}

// New is a device over store; nothing starts until Up or Resume.
func New(store *Store, logf logger.Logf) *Device {
	if logf == nil {
		logf = logger.Discard
	}
	return &Device{store: store, logf: logf}
}

// Joined tells whether the store holds a device that was up: its node
// starts again by itself (Resume).
func (d *Device) Joined() bool {
	return d.store.wantRunning()
}

// Resume starts the node of a device that was up, as tailscaled does at
// boot; it does nothing for one never up or brought down.
func (d *Device) Resume() error {
	if !d.Joined() {
		return nil
	}
	_, err := d.start(Options{})
	return err
}

// Release takes the node offline (the window hidden for long, docs/power.md);
// its state stays, and the next Dial or Resume starts it again.
func (d *Device) Release() {
	d.mu.Lock()
	n := d.node
	d.node = nil
	d.mu.Unlock()
	if n != nil {
		n.close()
	}
}

// Up brings the device up, as `tailscale up`: a device that needs a login
// gets a URL from control, handed to browse, unless an auth key logs it in.
// It returns once the device is Running. While control cannot be reached, it
// keeps trying, and after a while hands notice what is wrong, once.
func (d *Device) Up(ctx context.Context, o Options, browse func(url string), notice func(msg string)) error {
	n, err := d.start(o)
	if err != nil {
		return err
	}
	if _, err := n.lb.EditPrefs(&ipn.MaskedPrefs{Prefs: ipn.Prefs{WantRunning: true}, WantRunningSet: true}); err != nil {
		return err
	}
	if o.Hostname != "" {
		if _, err := n.lb.EditPrefs(&ipn.MaskedPrefs{Prefs: ipn.Prefs{Hostname: o.Hostname}, HostnameSet: true}); err != nil {
			return err
		}
	}
	watch, cancel := context.WithCancel(ctx)
	defer cancel()
	states := make(chan ipn.State, 8)
	urls := make(chan string, 4)
	errs := make(chan string, 4)
	ready := make(chan struct{})
	go n.lb.WatchNotifications(watch, ipn.NotifyInitialState, func() { close(ready) }, func(m *ipn.Notify) bool {
		if m.State != nil {
			select {
			case states <- *m.State:
			default:
			}
		}
		if m.ErrMessage != nil && *m.ErrMessage != "" {
			select {
			case errs <- *m.ErrMessage:
			default:
			}
		}
		if m.BrowseToURL != nil && *m.BrowseToURL != "" {
			select {
			case urls <- *m.BrowseToURL:
			default:
			}
		}
		return true
	})
	select {
	case <-ready:
	case <-ctx.Done():
		return ctx.Err()
	}
	asked := false
	shown := ""
	noticeAt := time.Now().Add(10 * time.Second)
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		switch n.lb.State() {
		case ipn.Running:
			return nil
		case ipn.NeedsLogin:
			if !asked {
				asked = true
				if err := n.lb.StartLoginInteractive(ctx); err != nil {
					return fmt.Errorf("login: %w", err)
				}
			}
		case ipn.NeedsMachineAuth:
			if shown != "machine-auth" {
				shown = "machine-auth"
				browse("")
			}
		}
		select {
		case u := <-urls:
			if u != shown && o.AuthKey == "" {
				shown = u
				browse(u)
			}
		case e := <-errs:
			// As the tailscale CLI: the backend's error ends `up` (it keeps trying meanwhile).
			return errors.New(e)
		case <-states:
		case <-tick.C:
			if shown == "" && notice != nil && !noticeAt.IsZero() && time.Now().After(noticeAt) {
				noticeAt = time.Time{}
				if h := n.lb.Status().Health; len(h) > 0 {
					notice(strings.Join(h, "; "))
				} else {
					notice("no answer from the coordination server yet")
				}
			}
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// Down takes the device offline and keeps it: its node does not start again
// by itself until the next Up (`tailscale down`).
func (d *Device) Down() error {
	d.mu.Lock()
	n := d.node
	d.mu.Unlock()
	if n == nil {
		d.store.setWantRunning(false)
		return nil
	}
	_, err := n.lb.EditPrefs(&ipn.MaskedPrefs{Prefs: ipn.Prefs{WantRunning: false}, WantRunningSet: true})
	d.Release()
	return err
}

// Logout logs the device out of the tailnet and forgets its node key
// (`tailscale logout`).
func (d *Device) Logout(ctx context.Context) error {
	n, err := d.start(Options{})
	if err != nil {
		return err
	}
	err = n.lb.Logout(ctx, ipnauth.Self)
	d.Release()
	d.store.clear()
	return err
}

// Status is the device and its peers, as `tailscale status` shows them.
type Status struct {
	State     string // ipn's backend state: NoState, NeedsLogin, Running, Stopped…
	AuthURL   string // where a pending login is done
	Self      Peer
	Peers     []Peer
	Tailnet   string
	MagicDNS  string // the tailnet's MagicDNS suffix, without a trailing dot
	LoginName string // the device's user
}

// Peer is one device of the tailnet.
type Peer struct {
	Name   string   // the MagicDNS name's first label
	DNS    string   // the MagicDNS name, no trailing dot
	IPs    []string // its tailnet addresses, IPv4 first
	OS     string
	User   string // its owner's login, or "tagged-devices"
	Online bool
	// Active: traffic went to it lately, directly to CurAddr (ip:port) or,
	// with no CurAddr, through DERP's Relay region.
	Active  bool
	CurAddr string
	Relay   string
}

// Status reads the running node; a device not started says only whether it
// was up ("Stopped") or never joined ("NoState").
func (d *Device) Status() Status {
	d.mu.Lock()
	n := d.node
	d.mu.Unlock()
	if n == nil {
		if d.Joined() {
			return Status{State: "Stopped"}
		}
		if d.store.hasProfile() {
			return Status{State: "Stopped"}
		}
		return Status{State: ipn.NoState.String()}
	}
	st := n.lb.Status()
	out := Status{State: st.BackendState, AuthURL: st.AuthURL, MagicDNS: strings.TrimSuffix(st.MagicDNSSuffix, ".")}
	if st.CurrentTailnet != nil {
		out.Tailnet = st.CurrentTailnet.Name
	}
	user := func(p *ipnstate.PeerStatus) string {
		if p.Tags != nil && p.Tags.Len() > 0 {
			return "tagged-devices"
		}
		if u, ok := st.User[p.UserID]; ok {
			return u.LoginName
		}
		return ""
	}
	if st.Self != nil {
		out.Self = peerOf(st.Self, user(st.Self))
		out.LoginName = out.Self.User
	}
	for _, p := range st.Peer {
		out.Peers = append(out.Peers, peerOf(p, user(p)))
	}
	sort.Slice(out.Peers, func(i, j int) bool { return out.Peers[i].DNS < out.Peers[j].DNS })
	return out
}

func peerOf(p *ipnstate.PeerStatus, user string) Peer {
	dns := strings.TrimSuffix(p.DNSName, ".")
	name, _, _ := strings.Cut(dns, ".")
	if name == "" {
		name = p.HostName
	}
	ips := make([]netip.Addr, len(p.TailscaleIPs))
	copy(ips, p.TailscaleIPs)
	sort.Slice(ips, func(i, j int) bool { return ips[i].Is4() && !ips[j].Is4() })
	out := Peer{Name: name, DNS: dns, OS: p.OS, User: user, Online: p.Online, Active: p.Active, CurAddr: p.CurAddr, Relay: p.Relay}
	for _, ip := range ips {
		out.IPs = append(out.IPs, ip.String())
	}
	return out
}

// Routes tells whether host is reached through the tailnet, as a laptop's
// routes and MagicDNS would send it: a tailnet address, or a device's
// MagicDNS name (short or full) while the device is up. The address to dial
// comes back with it.
func (d *Device) Routes(host string) (netip.Addr, bool) {
	host = strings.TrimSuffix(strings.Trim(host, "[]"), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip, tsaddr.IsTailscaleIP(ip) && d.Joined()
	}
	d.mu.Lock()
	n := d.node
	d.mu.Unlock()
	if n == nil {
		return netip.Addr{}, false
	}
	nm := n.lb.NetMap()
	if nm == nil {
		return netip.Addr{}, false
	}
	want := strings.ToLower(host)
	for _, p := range nm.Peers {
		dns := strings.ToLower(strings.TrimSuffix(p.Name(), "."))
		short, _, _ := strings.Cut(dns, ".")
		if dns != want && short != want {
			continue
		}
		var v6 netip.Addr
		for _, a := range p.Addresses().All() {
			if !a.IsSingleIP() {
				continue
			}
			if a.Addr().Is4() {
				return a.Addr(), true
			}
			v6 = a.Addr()
		}
		if v6.IsValid() {
			return v6, true
		}
	}
	return netip.Addr{}, false
}

// RoutesWait is Routes once a device that was up has joined again (after a
// start, a release or a sleep), so a MagicDNS name is not missed while the
// node is still on its way; a device not up answers at once.
func (d *Device) RoutesWait(ctx context.Context, host string) (netip.Addr, bool) {
	if ip, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		return ip, tsaddr.IsTailscaleIP(ip) && d.Joined()
	}
	if !d.Joined() {
		return netip.Addr{}, false
	}
	n, err := d.start(Options{})
	if err != nil {
		return netip.Addr{}, false
	}
	n.waitRunning(ctx)
	return d.Routes(host)
}

// ErrNotUp is a tailnet address dialed while the device is not up.
var ErrNotUp = errors.New("the tailnet is not up (tailscale up)")

// Dial opens a TCP connection through the tailnet to host (a tailnet
// address or a MagicDNS name) and port, starting the node of a device that
// was up if it is not running.
func (d *Device) Dial(ctx context.Context, host string, port int) (net.Conn, error) {
	if !d.Joined() {
		return nil, ErrNotUp
	}
	n, err := d.start(Options{})
	if err != nil {
		return nil, err
	}
	if err := n.waitRunning(ctx); err != nil {
		return nil, err
	}
	ip, ok := d.Routes(host)
	if !ok {
		return nil, fmt.Errorf("%s is not a device of the tailnet", host)
	}
	return n.dialer.UserDial(ctx, "tcp", net.JoinHostPort(ip.String(), strconv.Itoa(port)))
}

// start returns the running node, starting it if needed.
func (d *Device) start(o Options) (*node, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.node != nil {
		return d.node, nil
	}
	n, err := startNode(d.store, o, d.logf)
	if err != nil {
		return nil, err
	}
	d.node = n
	return n, nil
}

// node is a running tailnet node.
type node struct {
	lb     *ipnlocal.LocalBackend
	dialer *tsdial.Dialer
}

func startNode(store *Store, o Options, logf logger.Logf) (*node, error) {
	netns.SetEnabled(false)
	sys := tsd.NewSystem()
	sys.Set(store)
	dialer := &tsdial.Dialer{Logf: logf}
	dialer.SetBus(sys.Bus.Get())
	eng, err := wgengine.NewUserspaceEngine(logf, wgengine.Config{
		Dialer:        dialer,
		SetSubsystem:  sys.Set,
		ControlKnobs:  sys.ControlKnobs(),
		HealthTracker: sys.HealthTracker.Get(),
		ExtraRootCAs:  sys.ExtraRootCAs,
		Metrics:       sys.UserMetricsRegistry(),
		EventBus:      sys.Bus.Get(),
	})
	if err != nil {
		return nil, fmt.Errorf("tailnet: engine: %w", err)
	}
	sys.Set(eng)
	ns, err := netstack.Create(logf, sys.Tun.Get(), eng, sys.MagicSock.Get(), dialer, sys.DNSManager.Get(), sys.ProxyMapper())
	if err != nil {
		eng.Close()
		return nil, fmt.Errorf("tailnet: netstack: %w", err)
	}
	ns.SetMetricsRegistry(sys.UserMetricsRegistry())
	sys.Set(ns)
	ns.ProcessLocalIPs = true
	ns.ProcessSubnets = true
	// Every tailnet address goes through netstack: the page has no TUN.
	dialer.UseNetstackForIP = func(netip.Addr) bool { return true }
	dialer.NetstackDialTCP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextTCP(ctx, dst)
		if err != nil {
			return nil, err // not a typed nil
		}
		return c, nil
	}
	dialer.NetstackDialUDP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextUDP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return c, nil
	}
	sys.NetstackRouter.Set(true)
	sys.Tun.Get().Start()

	priv, err := logid.NewPrivateID()
	if err != nil {
		return nil, err
	}
	lb, err := ipnlocal.NewLocalBackend(logf, priv.Public(), sys, controlclient.LoginDefault)
	if err != nil {
		ns.Close()
		eng.Close()
		return nil, fmt.Errorf("tailnet: backend: %w", err)
	}
	if err := ns.Start(lb); err != nil {
		lb.Shutdown()
		return nil, fmt.Errorf("tailnet: netstack start: %w", err)
	}
	opts := ipn.Options{AuthKey: o.AuthKey}
	if !store.hasProfile() {
		// A new device: its first prefs. A device that joined keeps its own.
		hostname := o.Hostname
		if hostname == "" {
			hostname = DefaultHostname
		}
		opts.UpdatePrefs = &ipn.Prefs{ControlURL: o.ControlURL, WantRunning: true, Hostname: hostname}
	} else if o.ControlURL != "" {
		opts.UpdatePrefs = &ipn.Prefs{ControlURL: o.ControlURL, WantRunning: true, Hostname: firstNonEmpty(o.Hostname, store.hostname(), DefaultHostname)}
	}
	if err := lb.Start(opts); err != nil {
		lb.Shutdown()
		return nil, fmt.Errorf("tailnet: start: %w", err)
	}
	return &node{lb: lb, dialer: dialer}, nil
}

func firstNonEmpty(s ...string) string {
	for _, v := range s {
		if v != "" {
			return v
		}
	}
	return ""
}

// waitRunning waits for a node that was up to join again; a device whose
// login expired says so.
func (n *node) waitRunning(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	var since time.Time
	t := time.NewTicker(50 * time.Millisecond)
	defer t.Stop()
	for {
		switch s := n.lb.State(); s {
		case ipn.Running:
			return nil
		case ipn.NeedsLogin, ipn.NeedsMachineAuth:
			if since.IsZero() {
				since = time.Now()
			} else if time.Since(since) > 3*time.Second {
				if s == ipn.NeedsMachineAuth {
					return errors.New("the tailnet's admin has not approved this device yet")
				}
				return errors.New("the tailnet needs a login again (tailscale up)")
			}
		case ipn.Stopped:
			return ErrNotUp
		default:
			since = time.Time{}
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("the tailnet is still %v", n.lb.State())
		case <-t.C:
		}
	}
}

func (n *node) close() { n.lb.Shutdown() }
