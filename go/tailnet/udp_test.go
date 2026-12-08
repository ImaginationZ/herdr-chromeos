package tailnet

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"
)

// fakeUDP is a host whose sockets record what they send, and deliver what a test pushes.
type fakeUDP struct {
	mu    sync.Mutex
	socks []*fakeSock
}

type fakeSock struct {
	port   uint16
	recv   func([]byte, netip.AddrPort)
	ended  func(error)
	sent   []packet
	closed bool
}

func (h *fakeUDP) Bind(_ context.Context, network string, port uint16, recv func([]byte, netip.AddrPort), ended func(error)) (UDPSocket, error) {
	if network == "udp6" {
		return nil, ErrNoUDP
	}
	if port == 0 {
		port = 40000
	}
	s := &fakeSock{port: port, recv: recv, ended: ended}
	h.mu.Lock()
	h.socks = append(h.socks, s)
	h.mu.Unlock()
	return s, nil
}

func (h *fakeUDP) LocalAddrs() []netip.Addr { return []netip.Addr{netip.MustParseAddr("192.168.1.20")} }

func (s *fakeSock) LocalPort() uint16 { return s.port }
func (s *fakeSock) Send(b []byte, to netip.AddrPort) error {
	s.sent = append(s.sent, packet{append([]byte(nil), b...), to})
	return nil
}
func (s *fakeSock) Close() error { s.closed = true; return nil }

func TestPacketConnCarriesDatagramsBothWays(t *testing.T) {
	h := &fakeUDP{}
	pc, err := udpListener{h}.ListenPacket(context.Background(), "udp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if got := pc.LocalAddr().String(); got != "0.0.0.0:40000" {
		t.Errorf("LocalAddr = %s, want 0.0.0.0:40000 (magicsock reads the port from it)", got)
	}
	peer := netip.MustParseAddrPort("203.0.113.7:41641")
	c := pc.(*packetConn)
	if _, err := c.WriteToUDPAddrPort([]byte("ping"), peer); err != nil {
		t.Fatal(err)
	}
	// A v4-mapped address, as magicsock may hold one, goes out as IPv4.
	if _, err := c.WriteToUDPAddrPort([]byte("ping2"), netip.AddrPortFrom(netip.MustParseAddr("::ffff:203.0.113.7"), 41641)); err != nil {
		t.Fatal(err)
	}
	if _, err := c.WriteToUDPAddrPort([]byte("x"), netip.MustParseAddrPort("[2001:db8::1]:41641")); err == nil {
		t.Error("a udp4 socket sent to an IPv6 address")
	}
	s := h.socks[0]
	if len(s.sent) != 2 || string(s.sent[0].b) != "ping" || s.sent[0].from != peer || s.sent[1].from != peer {
		t.Fatalf("sent %+v", s.sent)
	}
	s.recv([]byte("pong"), peer)
	buf := make([]byte, 64)
	n, from, err := c.ReadFromUDPAddrPort(buf)
	if err != nil || string(buf[:n]) != "pong" || from != peer {
		t.Fatalf("read %q from %v, %v", buf[:n], from, err)
	}
	s.recv([]byte("pong2"), peer)
	n, addr, err := pc.ReadFrom(buf)
	if err != nil || string(buf[:n]) != "pong2" || addr.(*net.UDPAddr).AddrPort() != peer {
		t.Fatalf("ReadFrom: %q from %v, %v", buf[:n], addr, err)
	}
}

func TestPacketConnPortAndKinds(t *testing.T) {
	h := &fakeUDP{}
	pc, err := udpListener{h}.ListenPacket(context.Background(), "udp4", ":41641")
	if err != nil {
		t.Fatal(err)
	}
	pc.Close()
	if h.socks[0].port != 41641 || !h.socks[0].closed {
		t.Errorf("bound port %d, closed %v: want 41641, closed", h.socks[0].port, h.socks[0].closed)
	}
	if _, err := (udpListener{h}).ListenPacket(context.Background(), "udp6", ":0"); !errors.Is(err, ErrNoUDP) {
		t.Errorf("udp6 on a host without it: %v", err)
	}
	if _, err := (udpListener{h}).ListenPacket(context.Background(), "tcp", ":0"); err == nil {
		t.Error("a tcp listener from the UDP host")
	}
}

func TestPacketConnDeadlinesAndEnd(t *testing.T) {
	h := &fakeUDP{}
	pc, err := udpListener{h}.ListenPacket(context.Background(), "udp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	c := pc.(*packetConn)
	buf := make([]byte, 16)

	// A deadline in the past: at once.
	c.SetReadDeadline(time.Now().Add(-time.Second))
	if _, _, err := c.ReadFromUDPAddrPort(buf); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("past deadline: %v", err)
	}
	// A read blocked with no deadline wakes when one is set (as magicsock does to unblock a reader).
	c.SetReadDeadline(time.Time{})
	got := make(chan error, 1)
	go func() {
		_, _, err := c.ReadFromUDPAddrPort(buf)
		got <- err
	}()
	time.Sleep(20 * time.Millisecond)
	c.SetReadDeadline(time.Now().Add(10 * time.Millisecond))
	select {
	case err := <-got:
		if !errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("after a new deadline: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a blocked read did not see the new deadline")
	}
	// The host ending the socket ends a blocked read with its reason.
	c.SetReadDeadline(time.Time{})
	go func() {
		_, _, err := c.ReadFromUDPAddrPort(buf)
		got <- err
	}()
	time.Sleep(20 * time.Millisecond)
	h.socks[0].ended(errors.New("network changed"))
	select {
	case err := <-got:
		if err == nil || err.Error() != "network changed" {
			t.Fatalf("after the host ended it: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a blocked read did not see the end")
	}
	if _, err := c.WriteToUDPAddrPort([]byte("x"), netip.MustParseAddrPort("203.0.113.7:1")); err == nil {
		t.Error("a write after the end")
	}
}

func TestPacketConnDropsWhenBehind(t *testing.T) {
	h := &fakeUDP{}
	pc, err := udpListener{h}.ListenPacket(context.Background(), "udp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	from := netip.MustParseAddrPort("203.0.113.7:1")
	for i := 0; i < 2000; i++ {
		h.socks[0].recv([]byte{byte(i)}, from) // never blocks the host's event loop
	}
	if n := len(pc.(*packetConn).in); n != cap(pc.(*packetConn).in) {
		t.Errorf("queued %d, want the queue full (%d) and the rest dropped", n, cap(pc.(*packetConn).in))
	}
}
