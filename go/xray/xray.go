// Package xray is the app's Xray (the Xray network component; PLAN.md,
// *After M5: networks*): upstream Xray-core, all of it, run from an Xray
// client's own config.json as the xray command runs it on a laptop
// (VLESS, VMess, Trojan, Shadowsocks, REALITY, Vision, routing and the
// rest). The app builds Xray-core with the js/wasm patches in
// patches/xray-core (scripts/xray-core.mjs), and never reaches into it:
// this package calls its exported API only.
//
// Where a laptop's Xray uses the system's network, the app's uses what the
// page gives it (Options):
//
//   - Every TCP connection Xray opens (to its server, or a freedom
//     outbound's) goes through Dial: the app's Direct Sockets carrier, never
//     the browser's fetch or WebSocket, which ChromeOS's proxy setting would
//     send back into this Xray. UDP has no carrier yet: an outbound that
//     needs it fails.
//   - Xray's inbounds listen where Go's net package listens: in js/wasm, an
//     in-process network, which the app's own ssh reaches
//     (go/proxydial). Listen, where given, opens a real listener on the same
//     loopback port for each inbound (the page's TCPServerSocket) and every
//     connection it accepts is joined to the inbound, so ChromeOS's proxy
//     setting can point at it.
//
// Inbounds listen on loopback only: one with no listen address, 0.0.0.0,
// ::, ::1 or localhost listens on 127.0.0.1 here, with a warning; any other
// address (a LAN address, a unix socket) is refused.
package xray

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
	xlog "github.com/xtls/xray-core/app/log"
	clog "github.com/xtls/xray-core/common/log"
	xnet "github.com/xtls/xray-core/common/net"
	"github.com/xtls/xray-core/core"
	"github.com/xtls/xray-core/infra/conf"
	"github.com/xtls/xray-core/infra/conf/serial"
	"github.com/xtls/xray-core/transport/internet"

	// All of Xray, as its own xray command links it.
	_ "github.com/xtls/xray-core/main/distro/all"
)

// DefaultConfig is where `xray up` looks with no -c: the app's home's
// ~/.config/xray/config.json (relative to the home).
const DefaultConfig = ".config/xray/config.json"

// Options is what the page gives Xray.
type Options struct {
	// Dial opens a TCP connection for Xray's outbounds; nil: the system's.
	Dial func(ctx context.Context, host string, port int) (net.Conn, error)
	// Listen opens a real listener on 127.0.0.1:port for an inbound and
	// hands each connection it accepts to accept; nil: none (natively,
	// Xray's own listener is the real one).
	Listen func(port int, accept func(net.Conn)) (io.Closer, error)
	// Logf gets each line of Xray's log too (optional).
	Logf func(line string)
}

// Inbound is one of the config's inbounds, as the app listens for it.
type Inbound struct {
	Tag      string
	Protocol string
	// Address is where Xray listens (127.0.0.1:port); empty for a port range.
	Address string
	// Listener says whether the real loopback listener is open: "" with no
	// Listen, "listening", or why not.
	Listener string
}

// Status is the service as `xray status` shows it.
type Status struct {
	Running  bool
	Config   string
	Since    time.Time
	Inbounds []Inbound
	Warnings []string
}

// Service is the app's one Xray instance.
type Service struct {
	o   Options
	log *ring

	mu        sync.Mutex
	inst      *core.Instance
	status    Status
	listeners []io.Closer
}

// The app's ssh reaches the inbounds on 127.0.0.1 (a ProxyCommand of nc -x).
func init() { proxydial.Loopback = proxydial.DialLoopback }

var (
	theLog   = newRing(500)
	initOnce sync.Once
)

// New makes the service. There is one per process: Xray's system dialer and
// log handlers are its globals.
func New(o Options) *Service {
	initOnce.Do(func() {
		// Xray's log goes to the service's ring (`xray log`), whatever the
		// config names: a console here is the page's, and a file has no disk.
		creator := func(xlog.LogType, xlog.HandlerCreatorOptions) (clog.Handler, error) {
			return clog.NewLogger(func() clog.Writer { return theLog }), nil
		}
		_ = xlog.RegisterHandlerCreator(xlog.LogType_Console, creator)
		_ = xlog.RegisterHandlerCreator(xlog.LogType_File, creator)
	})
	theLog.setLogf(o.Logf)
	if o.Dial != nil {
		internet.UseAlternativeSystemDialer(dialer{o.Dial})
	}
	return &Service{o: o, log: theLog}
}

// dialer is Xray's system dialer over Options.Dial: TCP only.
type dialer struct {
	dial func(ctx context.Context, host string, port int) (net.Conn, error)
}

func (d dialer) Dial(ctx context.Context, _ xnet.Address, dst xnet.Destination, _ *internet.SocketConfig) (net.Conn, error) {
	if dst.Network != xnet.Network_TCP {
		return nil, fmt.Errorf("xray: %s to %s: this app has no UDP for Xray yet (TCP only)", dst.Network, dst.NetAddr())
	}
	host := dst.Address.String()
	if dst.Address.Family().IsDomain() {
		host = dst.Address.Domain()
	}
	return d.dial(ctx, host, int(dst.Port.Value()))
}

func (dialer) DestIpAddress() net.IP { return nil }

// Plan is a config read and checked: what Xray starts, and the inbounds.
type Plan struct {
	config   *core.Config
	Inbounds []Inbound
	Warnings []string
}

// Check reads a config.json as `xray run -test` does, with the app's rule
// for inbounds' addresses.
func Check(config []byte) (*Plan, error) {
	c, err := serial.DecodeJSONConfig(bytes.NewReader(config))
	if err != nil {
		return nil, err
	}
	p := &Plan{}
	for i := range c.InboundConfigs {
		ib := &c.InboundConfigs[i]
		name := ib.Tag
		if name == "" {
			name = fmt.Sprintf("%s (inbound %d)", ib.Protocol, i+1)
		}
		listen := ""
		if ib.ListenOn != nil && ib.ListenOn.Address != nil {
			listen = ib.ListenOn.String()
		}
		switch listen {
		case "127.0.0.1":
		case "", "0.0.0.0", "::", "::1", "localhost", "[::]", "[::1]":
			shown := listen
			if shown == "" {
				shown = "every address (no listen)"
			}
			p.Warnings = append(p.Warnings, fmt.Sprintf("inbound %s: listens on 127.0.0.1 here, not %s: this app listens on loopback only", name, shown))
			ib.ListenOn = &conf.Address{Address: xnet.LocalHostIP}
		default:
			return nil, fmt.Errorf("inbound %s listens on %s: this app listens on loopback only; set \"listen\": \"127.0.0.1\"", name, listen)
		}
		in := Inbound{Tag: ib.Tag, Protocol: ib.Protocol}
		if ib.PortList != nil && len(ib.PortList.Range) == 1 && ib.PortList.Range[0].From == ib.PortList.Range[0].To {
			in.Address = net.JoinHostPort("127.0.0.1", strconv.Itoa(int(ib.PortList.Range[0].From)))
		} else if ib.PortList != nil {
			p.Warnings = append(p.Warnings, fmt.Sprintf("inbound %s: a port range listens in this app only, not for ChromeOS", name))
		}
		p.Inbounds = append(p.Inbounds, in)
	}
	p.config, err = c.Build()
	if err != nil {
		return nil, err
	}
	return p, nil
}

// ErrNotUp is Down or Dial with no Xray running.
var ErrNotUp = errors.New("xray is not running (xray up)")

// Up starts Xray from a config (path is what Status shows), stopping the one
// running first.
func (s *Service) Up(path string, config []byte) (Status, error) {
	p, err := Check(config)
	if err != nil {
		return Status{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopLocked()
	inst, err := core.New(p.config)
	if err != nil {
		return Status{}, err
	}
	if err := inst.Start(); err != nil {
		inst.Close()
		return Status{}, err
	}
	s.inst = inst
	s.status = Status{Running: true, Config: path, Since: time.Now(), Inbounds: p.Inbounds, Warnings: p.Warnings}
	if s.o.Listen != nil {
		for i := range s.status.Inbounds {
			in := &s.status.Inbounds[i]
			if in.Address == "" {
				continue
			}
			_, port, _ := net.SplitHostPort(in.Address)
			n, _ := strconv.Atoi(port)
			address := in.Address
			l, err := s.o.Listen(n, func(c net.Conn) { go join(c, address) })
			if err != nil {
				in.Listener = err.Error()
				s.log.Write(fmt.Sprintf("app: inbound %s: no loopback listener for ChromeOS: %v\n", in.Address, err))
				continue
			}
			in.Listener = "listening"
			s.listeners = append(s.listeners, l)
		}
	}
	s.log.Write(fmt.Sprintf("app: Xray %s started from %s\n", core.Version(), path))
	return s.status, nil
}

// join pipes a connection a real listener accepted into Xray's inbound.
func join(c net.Conn, address string) {
	defer c.Close()
	_, port, _ := net.SplitHostPort(address)
	n, _ := strconv.Atoi(port)
	in, err := proxydial.DialLoopback(n)
	if err != nil {
		theLog.Write(fmt.Sprintf("app: a connection to %s: %v\n", address, err))
		return
	}
	defer in.Close()
	Pipe(c, in)
}

// Pipe copies both ways until both ends are done.
func Pipe(a, b net.Conn) {
	done := make(chan struct{}, 2)
	half := func(dst, src net.Conn) {
		io.Copy(dst, src)
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			cw.CloseWrite()
		} else {
			dst.Close()
		}
		done <- struct{}{}
	}
	go half(a, b)
	go half(b, a)
	<-done
	<-done
}

// Down stops Xray.
func (s *Service) Down() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inst == nil {
		return ErrNotUp
	}
	s.stopLocked()
	s.log.Write("app: Xray stopped\n")
	return nil
}

func (s *Service) stopLocked() {
	for _, l := range s.listeners {
		l.Close()
	}
	s.listeners = nil
	if s.inst != nil {
		s.inst.Close()
		s.inst = nil
	}
	s.status = Status{}
}

// Status is what runs now.
func (s *Service) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.status
	st.Inbounds = append([]Inbound(nil), st.Inbounds...)
	return st
}

// Log is the last n lines of Xray's log (all it keeps with n <= 0).
func (s *Service) Log(n int) []string { return s.log.last(n) }

// Follow calls f with each new log line until the returned stop is called.
func (s *Service) Follow(f func(line string)) (stop func()) { return s.log.follow(f) }

// Version is Xray's version line, as `xray version` prints it.
func Version() []string { return core.VersionStatement() }

// ring keeps the last lines of the log; it is Xray's log writer.
type ring struct {
	mu        sync.Mutex
	lines     []string
	max       int
	logf      func(string)
	followers map[int]func(string)
	next      int
}

func newRing(max int) *ring { return &ring{max: max, followers: map[int]func(string){}} }

func (r *ring) setLogf(f func(string)) {
	r.mu.Lock()
	r.logf = f
	r.mu.Unlock()
}

// Write takes one log message (Xray's Writer); it may hold several lines.
func (r *ring) Write(s string) error {
	r.mu.Lock()
	var out []func(string)
	if r.logf != nil {
		out = append(out, r.logf)
	}
	for _, f := range r.followers {
		out = append(out, f)
	}
	var added []string
	for _, line := range strings.Split(strings.TrimRight(s, "\n"), "\n") {
		r.lines = append(r.lines, line)
		added = append(added, line)
	}
	if len(r.lines) > r.max {
		r.lines = append([]string(nil), r.lines[len(r.lines)-r.max:]...)
	}
	r.mu.Unlock()
	for _, f := range out {
		for _, line := range added {
			f(line)
		}
	}
	return nil
}

func (r *ring) Close() error { return nil }

func (r *ring) last(n int) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if n <= 0 || n > len(r.lines) {
		n = len(r.lines)
	}
	return append([]string(nil), r.lines[len(r.lines)-n:]...)
}

func (r *ring) follow(f func(string)) func() {
	r.mu.Lock()
	id := r.next
	r.next++
	r.followers[id] = f
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		delete(r.followers, id)
		r.mu.Unlock()
	}
}
