package tailnet

// UDP a host lends the device, for direct paths to peers. In js/wasm, Go has
// no sockets, so Tailscale relays everything through DERP; with UDP from the
// page (Direct Sockets' UDPSocket in bound mode, src/carrier/direct-sockets.ts)
// and this project's patch to Tailscale (patches/tailscale), magicsock binds
// its sockets here, netcheck asks the DERP servers' STUN where the device is
// seen from, and peers are reached directly once a disco ping answers, with
// DERP as the fallback, as on a laptop.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"sync"
	"time"

	"tailscale.com/net/netmon"
	"tailscale.com/types/nettype"
	"tailscale.com/wgengine/magicsock"
)

// UDPHost is the UDP the host lends.
type UDPHost interface {
	// Bind opens a socket for network ("udp4" or "udp6") on port (0: any
	// port). Each datagram that arrives is handed to recv, from the event
	// loop or a goroutine, never concurrently; ended is called once when the
	// socket ends by itself.
	Bind(ctx context.Context, network string, port uint16, recv func(b []byte, from netip.AddrPort), ended func(error)) (UDPSocket, error)
	// LocalAddrs are the host's own addresses (its network's, not
	// loopback): the device's endpoints on the local network, and how
	// netcheck knows IPv4 or IPv6 is there at all.
	LocalAddrs() []netip.Addr
}

// UDPSocket is one socket Bind opened.
type UDPSocket interface {
	LocalPort() uint16
	Send(b []byte, to netip.AddrPort) error
	Close() error
}

// LendUDP gives every node that starts from now on the host's UDP: on js,
// direct paths; elsewhere, where Go has sockets, nothing changes. It is to
// be called before the first node starts.
func LendUDP(h UDPHost) {
	magicsock.SetJSPacketListener(udpListener{h})
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		var addrs []net.Addr
		for _, a := range h.LocalAddrs() {
			bits := 32
			if a.Is6() {
				bits = 128
			}
			addrs = append(addrs, &net.IPNet{IP: a.AsSlice(), Mask: net.CIDRMask(bits, bits)})
		}
		if len(addrs) == 0 {
			return nil, nil
		}
		return []netmon.Interface{{
			Interface: &net.Interface{Index: 1, MTU: 1500, Name: "page0", Flags: net.FlagUp | net.FlagRunning | net.FlagMulticast},
			AltAddrs:  addrs,
		}}, nil
	})
}

type udpListener struct{ h UDPHost }

func (l udpListener) ListenPacket(ctx context.Context, network, address string) (net.PacketConn, error) {
	if network != "udp4" && network != "udp6" {
		return nil, fmt.Errorf("tailnet: no %s socket", network)
	}
	_, p, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	var port uint16
	if _, err := fmt.Sscan(p, &port); p != "" && err != nil {
		return nil, fmt.Errorf("tailnet: port %q: %w", p, err)
	}
	return newPacketConn(ctx, l.h, network, port)
}

type packet struct {
	b    []byte
	from netip.AddrPort
}

// packetConn is a host's socket as the net.PacketConn (and nettype.PacketConn) magicsock reads.
type packetConn struct {
	sock    UDPSocket
	network string
	in      chan packet
	done    chan struct{}
	once    sync.Once
	err     error // why it ended, once done is closed

	mu       sync.Mutex
	deadline time.Time
	moved    chan struct{} // closed when the read deadline changes
}

var _ nettype.PacketConn = (*packetConn)(nil)

func newPacketConn(ctx context.Context, h UDPHost, network string, port uint16) (*packetConn, error) {
	c := &packetConn{network: network, in: make(chan packet, 512), done: make(chan struct{}), moved: make(chan struct{})}
	sock, err := h.Bind(ctx, network, port, func(b []byte, from netip.AddrPort) {
		select {
		case c.in <- packet{b, from}:
		default: // magicsock is behind: dropped, as UDP does
		}
	}, func(err error) { c.end(err) })
	if err != nil {
		return nil, err
	}
	c.sock = sock
	return c, nil
}

func (c *packetConn) end(err error) {
	c.once.Do(func() {
		if err == nil {
			err = net.ErrClosed
		}
		c.err = err
		close(c.done)
	})
}

func (c *packetConn) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	for {
		c.mu.Lock()
		deadline, moved := c.deadline, c.moved
		c.mu.Unlock()
		var expired <-chan time.Time
		var t *time.Timer
		if !deadline.IsZero() {
			d := time.Until(deadline)
			if d <= 0 {
				return 0, netip.AddrPort{}, os.ErrDeadlineExceeded
			}
			t = time.NewTimer(d)
			expired = t.C
		}
		n, from, err, again := c.readOnce(b, expired, moved)
		if t != nil {
			t.Stop()
		}
		if !again {
			return n, from, err
		}
	}
}

// readOnce waits for a datagram, the end, the deadline, or a new deadline (again).
func (c *packetConn) readOnce(b []byte, expired <-chan time.Time, moved chan struct{}) (int, netip.AddrPort, error, bool) {
	// Closed is closed: what is still queued is not read, as a closed socket's is not.
	select {
	case <-c.done:
		return 0, netip.AddrPort{}, c.err, false
	default:
	}
	select {
	case p := <-c.in:
		return copy(b, p.b), p.from, nil, false
	case <-c.done:
		return 0, netip.AddrPort{}, c.err, false
	case <-expired:
		return 0, netip.AddrPort{}, os.ErrDeadlineExceeded, false
	case <-moved:
		return 0, netip.AddrPort{}, nil, true
	}
}

func (c *packetConn) ReadFrom(b []byte) (int, net.Addr, error) {
	n, from, err := c.ReadFromUDPAddrPort(b)
	if err != nil {
		return n, nil, err
	}
	return n, net.UDPAddrFromAddrPort(from), nil
}

func (c *packetConn) WriteToUDPAddrPort(b []byte, to netip.AddrPort) (int, error) {
	select {
	case <-c.done:
		return 0, c.err
	default:
	}
	// A udp4 socket sends to IPv4 only, as the kernel's does, whatever form the address has.
	to = netip.AddrPortFrom(to.Addr().Unmap(), to.Port())
	if c.network == "udp4" && !to.Addr().Is4() || c.network == "udp6" && to.Addr().Is4() {
		return 0, fmt.Errorf("tailnet: a %s socket cannot send to %v", c.network, to)
	}
	if err := c.sock.Send(b, to); err != nil {
		return 0, err
	}
	return len(b), nil
}

func (c *packetConn) WriteTo(b []byte, addr net.Addr) (int, error) {
	ua, ok := addr.(*net.UDPAddr)
	if !ok {
		return 0, fmt.Errorf("tailnet: not a UDP address: %v", addr)
	}
	return c.WriteToUDPAddrPort(b, ua.AddrPort())
}

func (c *packetConn) Close() error {
	select {
	case <-c.done:
		return nil
	default:
	}
	c.end(net.ErrClosed)
	return c.sock.Close()
}

func (c *packetConn) LocalAddr() net.Addr {
	ip := net.IPv4zero
	if c.network == "udp6" {
		ip = net.IPv6zero
	}
	return &net.UDPAddr{IP: ip, Port: int(c.sock.LocalPort())}
}

func (c *packetConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.deadline = t
	close(c.moved)
	c.moved = make(chan struct{})
	c.mu.Unlock()
	return nil
}

// Writes never block: the host queues them.
func (c *packetConn) SetWriteDeadline(time.Time) error { return nil }

func (c *packetConn) SetDeadline(t time.Time) error { return c.SetReadDeadline(t) }

// ErrNoUDP is what a host's Bind returns for a kind of socket it cannot open.
var ErrNoUDP = errors.New("tailnet: the host has no UDP socket of that kind")
