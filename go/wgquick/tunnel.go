// Package wgquick is the app's WireGuard (PLAN.md, *After M5: networks*;
// docs/spike-networks.md, *WireGuard*): wg-quick's files and its tunnels, as
// on a laptop, each one wireguard-go's device (golang.zx2c4.com/wireguard,
// MIT, unmodified) with its tun/netstack (gVisor's TCP/IP in Go, no TUN).
//
// What a laptop's routing table does is Route: once a tunnel is up, an
// address inside one of its peers' AllowedIPs is reached through it (the
// longest prefix wins; the endpoints themselves never), and with DNS set,
// names are looked up with that DNS server inside the tunnel. Dial opens
// the TCP connection there, for go/sshlink.
//
// The UDP sockets are the caller's (DialUDP): Direct Sockets' UDPSocket in
// the app, a WebSocket relay in its test build, a real socket in the tests.
//
// The same code builds natively, for the tests.
package wgquick

import (
	"bufio"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// Kept is a tunnel that is up, as the app keeps it across restarts: its
// name and its file, read again at the next start, as wg-quick@<name> does
// under systemd.
type Kept struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// Options are what Tunnels need from the app.
type Options struct {
	DialUDP DialUDP
	// Save gets the tunnels that are up after each change (nil: not kept).
	Save func([]Kept)
	// Logf gets wireguard-go's errors (nil: discarded).
	Logf func(string, ...any)
}

// Tunnels are the app's WireGuard tunnels, in the order they came up.
type Tunnels struct {
	o Options

	mu   sync.Mutex
	list []*tunnel
}

type tunnel struct {
	name, path string
	cfg        *Config
	dev        *device.Device
	net        *netstack.Net
	bind       *bind

	mu       sync.Mutex
	released bool
}

// New is no tunnel up yet.
func New(o Options) *Tunnels {
	if o.Logf == nil {
		o.Logf = func(string, ...any) {}
	}
	return &Tunnels{o: o}
}

// Up brings a tunnel up from a wg-quick file's text, as `wg-quick up`.
// warn gets each line of the file the app reads but does not use.
func (t *Tunnels) Up(name, path, text string, warn func(string)) error {
	if !ValidName(name) {
		return fmt.Errorf("`%s' is not a valid interface name: 1 to 15 of a-z A-Z 0-9 _ = + . -", name)
	}
	cfg, err := Parse(text, warn)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	t.mu.Lock()
	for _, tn := range t.list {
		if tn.name == name {
			t.mu.Unlock()
			return fmt.Errorf("`%s' already exists", name)
		}
	}
	tn, err := t.start(name, path, cfg)
	if err != nil {
		t.mu.Unlock()
		return err
	}
	t.list = append(t.list, tn)
	t.mu.Unlock()
	t.save()
	return nil
}

// Down takes a tunnel down, as `wg-quick down`.
func (t *Tunnels) Down(name string) error {
	t.mu.Lock()
	var tn *tunnel
	for i, one := range t.list {
		if one.name == name {
			tn = one
			t.list = append(t.list[:i:i], t.list[i+1:]...)
			break
		}
	}
	t.mu.Unlock()
	if tn == nil {
		return fmt.Errorf("`%s' is not a WireGuard interface", name)
	}
	tn.dev.Close()
	t.save()
	return nil
}

// Resume brings up the tunnels that were up, each from its file as it is
// now, as wg-quick@ units do at boot. One whose file is gone or wrong is
// logged and no longer kept.
func (t *Tunnels) Resume(kept []Kept, read func(path string) (text string, ok bool, err error)) {
	for _, k := range kept {
		text, ok, err := read(k.Path)
		if err == nil && !ok {
			err = errors.New("no such file")
		}
		if err == nil {
			err = t.Up(k.Name, k.Path, text, func(w string) { t.o.Logf("wireguard: %s: %s", k.Path, w) })
		}
		if err != nil {
			t.o.Logf("wireguard: %s did not come back up: %v", k.Name, err)
		}
	}
	t.save()
}

// Release lets every tunnel's sockets go (the window hidden for long,
// docs/power.md): no keepalives, no handshakes. The next Dial or Route
// that needs one brings it back.
func (t *Tunnels) Release() {
	for _, tn := range t.tunnels() {
		tn.mu.Lock()
		if !tn.released {
			tn.released = true
			if err := tn.dev.Down(); err != nil {
				t.o.Logf("wireguard: %s: %v", tn.name, err)
			}
		}
		tn.mu.Unlock()
	}
}

func (tn *tunnel) wake() error {
	tn.mu.Lock()
	defer tn.mu.Unlock()
	if !tn.released {
		return nil
	}
	if err := tn.dev.Up(); err != nil {
		return fmt.Errorf("%s: %w", tn.name, err)
	}
	tn.released = false
	return nil
}

// Kept are the tunnels up now.
func (t *Tunnels) Kept() []Kept {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]Kept, 0, len(t.list))
	for _, tn := range t.list {
		out = append(out, Kept{Name: tn.name, Path: tn.path})
	}
	return out
}

func (t *Tunnels) save() {
	if t.o.Save != nil {
		t.o.Save(t.Kept())
	}
}

func (t *Tunnels) tunnels() []*tunnel {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]*tunnel(nil), t.list...)
}

func (t *Tunnels) start(name, path string, cfg *Config) (*tunnel, error) {
	addrs := make([]netip.Addr, 0, len(cfg.Addresses))
	for _, p := range cfg.Addresses {
		addrs = append(addrs, p.Addr())
	}
	mtu := cfg.MTU
	if mtu == 0 {
		mtu = DefaultMTU
	}
	tdev, tnet, err := netstack.CreateNetTUN(addrs, cfg.DNS, mtu)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	logf := t.o.Logf
	b := newBind(t.o.DialUDP, logf)
	dev := device.NewDevice(tdev, b, &device.Logger{
		Verbosef: func(string, ...any) {},
		Errorf:   func(format string, a ...any) { logf("wireguard: "+name+": "+format, a...) },
	})
	var uapi strings.Builder
	fmt.Fprintf(&uapi, "private_key=%s\nreplace_peers=true\n", hex.EncodeToString(cfg.PrivateKey[:]))
	for _, p := range cfg.Peers {
		fmt.Fprintf(&uapi, "public_key=%s\n", hex.EncodeToString(p.PublicKey[:]))
		if p.PresharedKey != nil {
			fmt.Fprintf(&uapi, "preshared_key=%s\n", hex.EncodeToString(p.PresharedKey[:]))
		}
		if p.Endpoint != "" {
			fmt.Fprintf(&uapi, "endpoint=%s\n", p.Endpoint)
		}
		fmt.Fprintf(&uapi, "persistent_keepalive_interval=%d\nreplace_allowed_ips=true\n", p.Keepalive)
		for _, a := range p.AllowedIPs {
			fmt.Fprintf(&uapi, "allowed_ip=%s\n", a)
		}
	}
	if err := dev.IpcSet(uapi.String()); err != nil {
		dev.Close()
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	return &tunnel{name: name, path: path, cfg: cfg, dev: dev, net: tnet, bind: b}, nil
}

// Route is where a host is reached.
type Route struct {
	Tunnel string     // the tunnel's name; "": not through a tunnel
	Addr   netip.Addr // the address to dial; invalid: the host as it is
}

// Route tells how host is reached, as a laptop with these tunnels up
// would: an address by the tunnels' AllowedIPs; a name, while a tunnel with
// DNS is up, by its address as that DNS server answers inside the tunnel
// (the tunnel up last whose file sets DNS, as resolvconf orders them). A
// name that server does not know is an error, as on the laptop. With no
// tunnel up, or none with DNS, a name is the carrier's to resolve.
func (t *Tunnels) Route(ctx context.Context, host string) (Route, error) {
	host = strings.TrimSuffix(strings.Trim(host, "[]"), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		if tn := t.match(ip); tn != nil {
			return Route{Tunnel: tn.name, Addr: ip}, nil
		}
		return Route{}, nil
	}
	var dns *tunnel
	for _, tn := range t.tunnels() {
		if len(tn.cfg.DNS) > 0 {
			dns = tn
		}
	}
	if dns == nil || host == "" {
		return Route{}, nil
	}
	if err := dns.wake(); err != nil {
		return Route{}, err
	}
	var names []string
	if !strings.Contains(host, ".") {
		for _, s := range dns.cfg.Search {
			names = append(names, host+"."+s)
		}
	}
	names = append(names, host)
	var lastErr error
	for _, n := range names {
		lctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		found, err := dns.net.LookupContextHost(lctx, n)
		cancel()
		if err != nil {
			lastErr = err
			continue
		}
		for _, a := range found {
			ip, err := netip.ParseAddr(a)
			if err != nil {
				continue
			}
			ip = ip.Unmap()
			if tn := t.match(ip); tn != nil {
				return Route{Tunnel: tn.name, Addr: ip}, nil
			}
			return Route{Addr: ip}, nil
		}
	}
	if lastErr == nil {
		lastErr = errors.New("no address")
	}
	return Route{}, fmt.Errorf("%s: not resolved by %s's DNS (%s): %w", host, dns.name, joinAddrs(dns.cfg.DNS), lastErr)
}

// match is the tunnel whose AllowedIPs hold ip most closely, the first up
// on a tie (a second route to the same prefix is refused on a laptop); no
// tunnel for an endpoint's own address.
func (t *Tunnels) match(ip netip.Addr) *tunnel {
	list := t.tunnels()
	for _, tn := range list {
		for _, p := range tn.cfg.Peers {
			if host, _, err := net.SplitHostPort(p.Endpoint); err == nil {
				if a, err := netip.ParseAddr(host); err == nil && a.Unmap() == ip {
					return nil
				}
			}
		}
		for _, a := range tn.bind.addrs() {
			if a == ip {
				return nil
			}
		}
	}
	var best *tunnel
	bits := -1
	for _, tn := range list {
		for _, p := range tn.cfg.Peers {
			for _, pre := range p.AllowedIPs {
				if pre.Contains(ip) && pre.Bits() > bits {
					best, bits = tn, pre.Bits()
				}
			}
		}
	}
	return best
}

// ErrNoTunnel is a Dial to an address no tunnel routes.
var ErrNoTunnel = errors.New("no WireGuard tunnel routes this address")

// Dial opens a TCP connection through the tunnel that routes host,
// bringing back a released one.
func (t *Tunnels) Dial(ctx context.Context, host string, port int) (net.Conn, error) {
	r, err := t.Route(ctx, host)
	if err != nil {
		return nil, err
	}
	if r.Tunnel == "" {
		return nil, ErrNoTunnel
	}
	var tn *tunnel
	for _, one := range t.tunnels() {
		if one.name == r.Tunnel {
			tn = one
		}
	}
	if tn == nil {
		return nil, ErrNoTunnel
	}
	if err := tn.wake(); err != nil {
		return nil, err
	}
	c, err := tn.net.DialContextTCPAddrPort(ctx, netip.AddrPortFrom(r.Addr, uint16(port)))
	if err != nil {
		return nil, fmt.Errorf("%s through %s: %w", netip.AddrPortFrom(r.Addr, uint16(port)), tn.name, err)
	}
	return c, nil
}

// Status is one tunnel as `wg show` shows it.
type Status struct {
	Name       string
	PublicKey  Key
	ListenPort int
	Addresses  []netip.Prefix
	DNS        []netip.Addr
	Peers      []PeerStatus
}

// PeerStatus is one of its peers.
type PeerStatus struct {
	PublicKey     Key
	PresharedKey  bool
	Endpoint      string
	AllowedIPs    []netip.Prefix
	LastHandshake time.Time // zero: none yet
	Rx, Tx        int64
	Keepalive     int
}

// Status is every tunnel up, in the order they came up.
func (t *Tunnels) Status() []Status {
	var out []Status
	for _, tn := range t.tunnels() {
		st := Status{Name: tn.name, PublicKey: tn.cfg.PrivateKey.PublicKey(), Addresses: tn.cfg.Addresses, DNS: tn.cfg.DNS}
		live := map[string]PeerStatus{}
		if text, err := tn.dev.IpcGet(); err == nil {
			var cur *PeerStatus
			var key string
			var sec, nsec int64
			flush := func() {
				if cur != nil {
					if sec != 0 || nsec != 0 {
						cur.LastHandshake = time.Unix(sec, nsec)
					}
					live[key] = *cur
				}
			}
			sc := bufio.NewScanner(strings.NewReader(text))
			for sc.Scan() {
				k, v, _ := strings.Cut(sc.Text(), "=")
				n, _ := strconv.ParseInt(v, 10, 64)
				switch k {
				case "public_key":
					flush()
					cur, key, sec, nsec = &PeerStatus{}, v, 0, 0
				case "last_handshake_time_sec":
					sec = n
				case "last_handshake_time_nsec":
					nsec = n
				case "rx_bytes":
					if cur != nil {
						cur.Rx = n
					}
				case "tx_bytes":
					if cur != nil {
						cur.Tx = n
					}
				}
			}
			flush()
		}
		for _, p := range tn.cfg.Peers {
			ps := live[hex.EncodeToString(p.PublicKey[:])]
			ps.PublicKey, ps.PresharedKey, ps.Endpoint, ps.AllowedIPs, ps.Keepalive = p.PublicKey, p.PresharedKey != nil, p.Endpoint, p.AllowedIPs, p.Keepalive
			if host, port, err := net.SplitHostPort(p.Endpoint); err == nil {
				if _, err := netip.ParseAddr(host); err != nil {
					// As wg shows it: the address the name resolved to.
					if a := tn.bind.addrOf(&endpoint{b: tn.bind, host: host, port: atoi(port)}); a.IsValid() {
						ps.Endpoint = net.JoinHostPort(a.String(), port)
					}
				}
			}
			st.Peers = append(st.Peers, ps)
		}
		out = append(out, st)
	}
	return out
}

func atoi(s string) int { n, _ := strconv.Atoi(s); return n }

func joinAddrs(a []netip.Addr) string {
	s := make([]string, len(a))
	for i, ip := range a {
		s[i] = ip.String()
	}
	return strings.Join(s, ", ")
}

// Close takes every tunnel down without forgetting them (the tests).
func (t *Tunnels) Close() {
	for _, tn := range t.tunnels() {
		tn.dev.Close()
	}
}
