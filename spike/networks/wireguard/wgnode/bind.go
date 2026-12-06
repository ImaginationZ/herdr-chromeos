package wgnode

import (
	"net"
	"net/netip"
	"sync"

	"golang.zx2c4.com/wireguard/conn"
)

// Datagrams is a UDP socket connected to the peer's endpoint: what Direct
// Sockets' UDPSocket gives in connected mode ({remoteAddress, remotePort}),
// one message per datagram.
type Datagrams interface {
	ReadPacket(p []byte) (int, error) // blocks for the next datagram
	WritePacket(p []byte) error
	Close() error
}

// peerEndpoint is what the device is told; the socket is already connected,
// so bind ignores it.
const peerEndpoint = "192.0.2.1:51820"

// bind is wireguard-go's conn.Bind over one Datagrams: one endpoint, no
// batching, no sticky source address, no roaming.
type bind struct {
	mu   sync.Mutex
	s    Datagrams
	open bool
}

func newBind(s Datagrams) *bind { return &bind{s: s} }

type endpoint struct{}

func (endpoint) ClearSrc()           {}
func (endpoint) SrcToString() string { return "" }
func (endpoint) DstToString() string { return peerEndpoint }
func (endpoint) DstToBytes() []byte {
	a := netip.MustParseAddrPort(peerEndpoint)
	b, _ := a.MarshalBinary()
	return b
}
func (endpoint) DstIP() netip.Addr { return netip.MustParseAddrPort(peerEndpoint).Addr() }
func (endpoint) SrcIP() netip.Addr { return netip.Addr{} }

func (b *bind) Open(uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.open {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	b.open = true
	recv := func(packets [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		n, err := b.s.ReadPacket(packets[0])
		if err != nil {
			return 0, net.ErrClosed // the device stops this receive loop
		}
		sizes[0] = n
		eps[0] = endpoint{}
		return 1, nil
	}
	return []conn.ReceiveFunc{recv}, 51820, nil
}

// Close closes the socket, which ends the receive loop the device waits for.
// The device also closes its bind to rebind (on Up after Down, or a new
// listen port); the spike does neither, and a real one would reopen the
// socket in Open.
func (b *bind) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.open {
		return nil
	}
	b.open = false
	return b.s.Close()
}

func (b *bind) SetMark(uint32) error { return nil }
func (b *bind) BatchSize() int       { return 1 }

func (b *bind) Send(bufs [][]byte, _ conn.Endpoint) error {
	for _, p := range bufs {
		if err := b.s.WritePacket(p); err != nil {
			return err
		}
	}
	return nil
}

func (b *bind) ParseEndpoint(string) (conn.Endpoint, error) { return endpoint{}, nil }
