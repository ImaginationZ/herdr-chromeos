package wgquick

import (
	"context"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"
)

// Datagrams is a UDP socket connected to one endpoint, one message per
// datagram: what Direct Sockets' UDPSocket gives in connected mode
// ({remoteAddress, remotePort}), or the test build's WebSocket relay.
type Datagrams interface {
	ReadPacket(p []byte) (int, error) // blocks for the next datagram
	WritePacket(p []byte) error
	Close() error
}

// DialUDP opens a Datagrams to host:port (host: an address or a name the
// carrier resolves). addr is the address it reached, when known: the app
// keeps it out of the tunnel's routes, as wg-quick keeps the endpoint out.
type DialUDP func(ctx context.Context, host string, port int) (d Datagrams, addr netip.Addr, err error)

// bind is wireguard-go's conn.Bind over connected datagram sockets: one
// socket for each peer's endpoint, opened on the first datagram to it and
// reopened after the device closes the bind (Down, then Up). No batching,
// no sticky source address; a peer that roams to another address is not
// heard, as a connected socket hears only its endpoint.
type bind struct {
	dial DialUDP
	logf func(string, ...any)

	mu       sync.Mutex
	open     bool
	recv     chan datagram
	done     chan struct{}
	socks    map[string]*socket
	resolved map[string]netip.Addr // endpoint → the address its socket reached, kept across closes
}

type socket struct {
	ready chan struct{} // closed once d or err is set
	d     Datagrams
	err   error
}

type datagram struct {
	b  []byte
	ep *endpoint
}

func newBind(dial DialUDP, logf func(string, ...any)) *bind {
	return &bind{dial: dial, logf: logf, socks: map[string]*socket{}, resolved: map[string]netip.Addr{}}
}

// endpoint is a peer's Endpoint as the config gives it: host:port.
type endpoint struct {
	b    *bind
	host string
	port int
}

func (e *endpoint) key() string         { return net.JoinHostPort(e.host, strconv.Itoa(e.port)) }
func (e *endpoint) ClearSrc()           {}
func (e *endpoint) SrcToString() string { return "" }
func (e *endpoint) DstToString() string { return e.key() }
func (e *endpoint) SrcIP() netip.Addr   { return netip.Addr{} }
func (e *endpoint) DstToBytes() []byte  { return []byte(e.key()) }
func (e *endpoint) DstIP() netip.Addr   { return e.b.addrOf(e) }
func (b *bind) SetMark(uint32) error    { return nil }
func (b *bind) BatchSize() int          { return 1 }

func (b *bind) addrOf(e *endpoint) netip.Addr {
	if ip, err := netip.ParseAddr(e.host); err == nil {
		return ip.Unmap()
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.resolved[e.key()]
}

// addrs are the endpoints' addresses known so far.
func (b *bind) addrs() []netip.Addr {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]netip.Addr, 0, len(b.resolved))
	for _, a := range b.resolved {
		out = append(out, a)
	}
	return out
}

func (b *bind) ParseEndpoint(s string) (conn.Endpoint, error) {
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return nil, err
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		return nil, err
	}
	return &endpoint{b: b, host: host, port: n}, nil
}

func (b *bind) Open(uint16) ([]conn.ReceiveFunc, uint16, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.open {
		return nil, 0, conn.ErrBindAlreadyOpen
	}
	b.open = true
	recv := make(chan datagram, 256)
	done := make(chan struct{})
	b.recv, b.done = recv, done
	fn := func(packets [][]byte, sizes []int, eps []conn.Endpoint) (int, error) {
		select {
		case d := <-recv:
			sizes[0] = copy(packets[0], d.b)
			eps[0] = d.ep
			return 1, nil
		case <-done:
			return 0, net.ErrClosed // the device stops this receive loop
		}
	}
	return []conn.ReceiveFunc{fn}, 0, nil
}

// Close closes every socket, which ends the receive loop the device waits
// for; the next Open starts afresh.
func (b *bind) Close() error {
	b.mu.Lock()
	if !b.open {
		b.mu.Unlock()
		return nil
	}
	b.open = false
	close(b.done)
	socks := b.socks
	b.socks = map[string]*socket{}
	b.mu.Unlock()
	for _, s := range socks {
		go func() {
			<-s.ready
			if s.d != nil {
				s.d.Close()
			}
		}()
	}
	return nil
}

func (b *bind) Send(bufs [][]byte, ep conn.Endpoint) error {
	e, ok := ep.(*endpoint)
	if !ok {
		return conn.ErrWrongEndpointType
	}
	s, err := b.socketFor(e)
	if err != nil {
		return err
	}
	for _, p := range bufs {
		if err := s.d.WritePacket(p); err != nil {
			b.drop(e.key(), s)
			return err
		}
	}
	return nil
}

// socketFor is the endpoint's socket, opened if there is none.
func (b *bind) socketFor(e *endpoint) (*socket, error) {
	key := e.key()
	b.mu.Lock()
	if !b.open {
		b.mu.Unlock()
		return nil, net.ErrClosed
	}
	s, ok := b.socks[key]
	if !ok {
		s = &socket{ready: make(chan struct{})}
		b.socks[key] = s
		recv, done := b.recv, b.done
		b.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		d, addr, err := b.dial(ctx, e.host, e.port)
		cancel()
		b.mu.Lock()
		s.d, s.err = d, err
		if err == nil && addr.IsValid() {
			b.resolved[key] = addr.Unmap()
		}
		current := b.socks[key] == s
		if err != nil && current {
			delete(b.socks, key) // the next datagram tries again
		}
		b.mu.Unlock()
		close(s.ready)
		if err != nil {
			b.logf("wireguard: no socket to %s: %v", key, err)
			return nil, err
		}
		if !current {
			d.Close() // closed meanwhile
			return nil, net.ErrClosed
		}
		go b.read(key, s, e, recv, done)
		return s, nil
	}
	b.mu.Unlock()
	<-s.ready
	if s.err != nil {
		return nil, s.err
	}
	return s, nil
}

func (b *bind) read(key string, s *socket, e *endpoint, recv chan<- datagram, done <-chan struct{}) {
	buf := make([]byte, 65535)
	for {
		n, err := s.d.ReadPacket(buf)
		if err != nil {
			b.drop(key, s)
			return
		}
		select {
		case recv <- datagram{b: append([]byte(nil), buf[:n]...), ep: e}:
		case <-done:
			return
		default:
			// The device is behind: drop it, as a full UDP receive buffer does.
		}
	}
}

// drop forgets a socket that failed; the next datagram opens another.
func (b *bind) drop(key string, s *socket) {
	b.mu.Lock()
	if b.socks[key] == s {
		delete(b.socks, key)
	}
	b.mu.Unlock()
	s.d.Close()
}
