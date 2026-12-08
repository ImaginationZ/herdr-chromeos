package wgquick

import (
	"bufio"
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

func TestParse(t *testing.T) {
	priv, _ := GenKey()
	peer, _ := GenKey()
	psk, _ := GenPSK()
	text := fmt.Sprintf(`# a laptop's wg0
[Interface]
PrivateKey = %s
Address = 10.9.0.2/24, fd00:9::2/64
DNS = 10.9.0.1, lan
ListenPort = 51820
MTU = 1380
PostUp = echo up  # ignored, with a warning

[peer]
publickey = %s
PresharedKey = %s
Endpoint = vpn.example.invalid:51820
AllowedIPs = 10.9.0.0/24, 0.0.0.0/0, ::/0
PersistentKeepalive = 25

[Peer]
PublicKey = %s
Endpoint = [2001:db8::1]:51821
AllowedIPs = 192.168.7.1
PersistentKeepalive = off
`, priv, peer.PublicKey(), psk, priv.PublicKey())
	var warned []string
	c, err := Parse(text, func(w string) { warned = append(warned, w) })
	if err != nil {
		t.Fatal(err)
	}
	if c.PrivateKey != priv || c.MTU != 1380 || c.ListenPort != 51820 {
		t.Fatalf("interface: %+v", c)
	}
	if got := fmt.Sprint(c.Addresses, c.DNS, c.Search); got != "[10.9.0.2/24 fd00:9::2/64] [10.9.0.1] [lan]" {
		t.Fatalf("addresses, DNS: %s", got)
	}
	if len(warned) != 1 || !strings.Contains(warned[0], "PostUp is ignored") {
		t.Fatalf("warnings: %q", warned)
	}
	if len(c.Peers) != 2 {
		t.Fatalf("peers: %d", len(c.Peers))
	}
	p := c.Peers[0]
	if p.PublicKey != peer.PublicKey() || p.PresharedKey == nil || *p.PresharedKey != psk || p.Endpoint != "vpn.example.invalid:51820" || p.Keepalive != 25 {
		t.Fatalf("peer 1: %+v", p)
	}
	if fmt.Sprint(p.AllowedIPs) != "[10.9.0.0/24 0.0.0.0/0 ::/0]" {
		t.Fatalf("allowed: %v", p.AllowedIPs)
	}
	if q := c.Peers[1]; q.Endpoint != "[2001:db8::1]:51821" || fmt.Sprint(q.AllowedIPs) != "[192.168.7.1/32]" || q.Keepalive != 0 {
		t.Fatalf("peer 2: %+v", q)
	}

	for _, bad := range []struct{ text, want string }{
		{"[Interface]\nAddress = 10.0.0.1/32\n", "no PrivateKey"},
		{"[Interface]\nPrivateKey = " + priv.String() + "\n", "no Address"},
		{"PrivateKey = x\n", "before [Interface]"},
		{"[Interface]\nPrivateKey = abc\n", "PrivateKey: not a WireGuard key"},
		{"[Interface]\nPrivateKey = " + priv.String() + "\nAddress = 10.0.0.1/32\nColour = blue\n", "unknown key Colour"},
		{"[Interface]\nPrivateKey = " + priv.String() + "\nAddress = 10.0.0.1/32\n[Peer]\nEndpoint = host\n", "Endpoint \"host\" is not host:port"},
		{"[Interface]\nPrivateKey = " + priv.String() + "\nAddress = 10.0.0.1/32\n[Peer]\nAllowedIPs = 10.0.0.0/8\n", "no PublicKey"},
		{"[Interface]\nPrivateKey = " + priv.String() + "\nAddress = 10.0.0.1/32\n[Wat]\n", "unknown section"},
	} {
		if _, err := Parse(bad.text, nil); err == nil || !strings.Contains(err.Error(), bad.want) {
			t.Errorf("Parse(%q) = %v, want %q", bad.text, err, bad.want)
		}
	}
}

func TestKeys(t *testing.T) {
	// RFC 7748, 6.1: Alice's private and public keys.
	a, _ := hex.DecodeString("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")
	var k Key
	copy(k[:], a)
	if pub := k.PublicKey(); hex.EncodeToString(pub[:]) != "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a" {
		t.Fatalf("public key %x", pub)
	}
	g, _ := GenKey()
	if g[0]&7 != 0 || g[31]&128 != 0 || g[31]&64 == 0 {
		t.Fatalf("not clamped: %x", g)
	}
	if back, err := ParseKey(g.String()); err != nil || back != g {
		t.Fatalf("round trip: %v", err)
	}
	if !ValidName("wg0") || !ValidName("home-vpn.1") || ValidName("a-name-too-long-0") || ValidName("a/b") || ValidName("") {
		t.Fatal("ValidName")
	}
}

func TestMatch(t *testing.T) {
	mk := func(name, endpoint string, allowed ...string) *tunnel {
		p := Peer{Endpoint: endpoint}
		for _, a := range allowed {
			p.AllowedIPs = append(p.AllowedIPs, netip.MustParsePrefix(a))
		}
		return &tunnel{name: name, cfg: &Config{Peers: []Peer{p}}, bind: newBind(nil, nil)}
	}
	full := mk("full", "198.51.100.1:51820", "0.0.0.0/0", "::/0")
	t.Run("one", func(t *testing.T) {
		ts := &Tunnels{list: []*tunnel{mk("wg0", "127.0.0.1:1", "10.9.0.0/24")}}
		for ip, want := range map[string]string{"10.9.0.1": "wg0", "10.9.1.1": "", "192.168.1.1": "", "::1": ""} {
			if got := name(ts.match(netip.MustParseAddr(ip))); got != want {
				t.Errorf("%s: %q, want %q", ip, got, want)
			}
		}
	})
	t.Run("longest prefix, first up on a tie, never an endpoint", func(t *testing.T) {
		second := mk("wg1", "127.0.0.1:2", "10.9.0.0/24", "10.9.0.128/25")
		ts := &Tunnels{list: []*tunnel{full, mk("wg0", "127.0.0.1:1", "10.9.0.0/24"), second}}
		second.bind.resolved["vpn:1"] = netip.MustParseAddr("203.0.113.9")
		for ip, want := range map[string]string{
			"10.9.0.1":     "wg0",  // a /24 in both: the first up
			"10.9.0.200":   "wg1",  // the /25 is closer
			"192.0.2.1":    "full", // 0.0.0.0/0
			"2001:db8::1":  "full",
			"198.51.100.1": "", // full's own endpoint
			"127.0.0.1":    "", // wg0's endpoint
			"203.0.113.9":  "", // where wg1's endpoint name resolved
		} {
			if got := name(ts.match(netip.MustParseAddr(ip))); got != want {
				t.Errorf("%s: %q, want %q", ip, got, want)
			}
		}
	})
}

func name(t *tunnel) string {
	if t == nil {
		return ""
	}
	return t.name
}

// udpSocket is Datagrams over a connected UDP socket.
type udpSocket struct{ net.Conn }

func (u udpSocket) ReadPacket(p []byte) (int, error) { return u.Read(p) }
func (u udpSocket) WritePacket(p []byte) error       { _, err := u.Write(p); return err }

type dialer struct {
	mu    sync.Mutex
	opens int
}

func (d *dialer) dial(_ context.Context, host string, port int) (Datagrams, netip.Addr, error) {
	c, err := net.Dial("udp", net.JoinHostPort(host, fmt.Sprint(port)))
	if err != nil {
		return nil, netip.Addr{}, err
	}
	d.mu.Lock()
	d.opens++
	d.mu.Unlock()
	return udpSocket{c}, c.RemoteAddr().(*net.UDPAddr).AddrPort().Addr().Unmap(), nil
}

func (d *dialer) count() int { d.mu.Lock(); defer d.mu.Unlock(); return d.opens }

// peer is a WireGuard peer on loopback: wireguard-go with its own netstack,
// at 10.9.0.1, a line server on port 22 ("hello from the peer") and a DNS
// server on port 53 (box.lan: 10.9.0.1; out.lan: 192.0.2.7).
type peer struct {
	pub      Key
	endpoint string
}

func newPeer(t *testing.T, client Key) *peer {
	priv, _ := GenKey()
	tdev, tnet, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("10.9.0.1")}, nil, DefaultMTU)
	if err != nil {
		t.Fatal(err)
	}
	dev := device.NewDevice(tdev, conn.NewDefaultBind(), device.NewLogger(device.LogLevelError, "peer: "))
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	port := l.LocalAddr().(*net.UDPAddr).Port
	l.Close()
	if err := dev.IpcSet(fmt.Sprintf("private_key=%x\nlisten_port=%d\npublic_key=%x\nallowed_ip=10.9.0.2/32\n", priv[:], port, client[:])); err != nil {
		t.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(dev.Close)
	ln, err := tnet.ListenTCPAddrPort(netip.MustParseAddrPort("10.9.0.1:22"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				io.WriteString(c, "hello from the peer\n")
				io.Copy(io.Discard, c)
			}()
		}
	}()
	dns, err := tnet.ListenUDPAddrPort(netip.MustParseAddrPort("10.9.0.1:53"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dns.Close() })
	go serveDNS(dns, map[string]string{"box.lan.": "10.9.0.1", "out.lan.": "192.0.2.7"})
	return &peer{pub: priv.PublicKey(), endpoint: fmt.Sprintf("127.0.0.1:%d", port)}
}

func serveDNS(c net.PacketConn, names map[string]string) {
	buf := make([]byte, 1500)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return
		}
		var p dnsmessage.Parser
		h, err := p.Start(buf[:n])
		if err != nil {
			continue
		}
		q, err := p.Question()
		if err != nil {
			continue
		}
		b := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: h.ID, Response: true, Authoritative: true, RCode: dnsmessage.RCodeSuccess})
		b.StartQuestions()
		b.Question(q)
		b.StartAnswers()
		if a, ok := names[strings.ToLower(q.Name.String())]; ok && q.Type == dnsmessage.TypeA {
			b.AResource(dnsmessage.ResourceHeader{Name: q.Name, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: netip.MustParseAddr(a).As4()})
		} else if !ok {
			b = dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: h.ID, Response: true, RCode: dnsmessage.RCodeNameError})
			b.StartQuestions()
			b.Question(q)
		}
		out, _ := b.Finish()
		c.WriteTo(out, from)
	}
}

func readLine(t *testing.T, c net.Conn) string {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	s, err := bufio.NewReader(c).ReadString('\n')
	if err != nil {
		t.Fatalf("reading from the peer: %v", err)
	}
	return strings.TrimSpace(s)
}

// TestTunnel runs a tunnel to a real wireguard-go peer over UDP on
// loopback: up, a connection through it, a released tunnel back on the
// next dial, DNS inside the tunnel, the kept list, down.
func TestTunnel(t *testing.T) {
	client, _ := GenKey()
	p := newPeer(t, client.PublicKey())
	d := &dialer{}
	var saved [][]Kept
	var mu sync.Mutex
	ts := New(Options{DialUDP: d.dial, Save: func(k []Kept) { mu.Lock(); saved = append(saved, k); mu.Unlock() }, Logf: t.Logf})
	t.Cleanup(ts.Close)
	conf := fmt.Sprintf("[Interface]\nPrivateKey = %s\nAddress = 10.9.0.2/32\nDNS = 10.9.0.1, lan\n\n[Peer]\nPublicKey = %s\nEndpoint = %s\nAllowedIPs = 10.9.0.0/24\nPersistentKeepalive = 25\n", client, p.pub, p.endpoint)
	if err := ts.Up("wg0", "/home/herdr-chromeos/.config/wireguard/wg0.conf", conf, nil); err != nil {
		t.Fatal(err)
	}
	if err := ts.Up("wg0", "x", conf, nil); err == nil || !strings.Contains(err.Error(), "`wg0' already exists") {
		t.Fatalf("second up: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	c, err := ts.Dial(ctx, "10.9.0.1", 22)
	if err != nil {
		t.Fatal(err)
	}
	if got := readLine(t, c); got != "hello from the peer" {
		t.Fatalf("got %q", got)
	}
	c.Close()

	st := ts.Status()
	if len(st) != 1 || st[0].Name != "wg0" || st[0].PublicKey != client.PublicKey() || len(st[0].Peers) != 1 {
		t.Fatalf("status: %+v", st)
	}
	if ps := st[0].Peers[0]; ps.LastHandshake.IsZero() || ps.Rx == 0 || ps.Tx == 0 || ps.Endpoint != p.endpoint || ps.Keepalive != 25 {
		t.Fatalf("peer status: %+v", ps)
	}

	// Names: through the tunnel's DNS, with its search domain.
	for host, want := range map[string]Route{
		"box":       {Tunnel: "wg0", Addr: netip.MustParseAddr("10.9.0.1")},
		"box.lan":   {Tunnel: "wg0", Addr: netip.MustParseAddr("10.9.0.1")},
		"out.lan":   {Addr: netip.MustParseAddr("192.0.2.7")},
		"10.9.0.77": {Tunnel: "wg0", Addr: netip.MustParseAddr("10.9.0.77")},
		"10.10.0.1": {},
		"127.0.0.1": {},
	} {
		r, err := ts.Route(ctx, host)
		if err != nil || r != want {
			t.Errorf("Route(%s) = %+v, %v; want %+v", host, r, err, want)
		}
	}
	if _, err := ts.Route(ctx, "nowhere.lan"); err == nil || !strings.Contains(err.Error(), "not resolved by wg0's DNS (10.9.0.1)") {
		t.Errorf("an unknown name: %v", err)
	}

	// Released: the socket goes; the next dial opens another.
	opens := d.count()
	ts.Release()
	c, err = ts.Dial(ctx, "box", 22)
	if err != nil {
		t.Fatal(err)
	}
	if got := readLine(t, c); got != "hello from the peer" {
		t.Fatalf("after a release: %q", got)
	}
	c.Close()
	if d.count() <= opens {
		t.Fatalf("no new socket after the release (%d, then %d)", opens, d.count())
	}

	if err := ts.Down("wg0"); err != nil {
		t.Fatal(err)
	}
	if err := ts.Down("wg0"); err == nil || !strings.Contains(err.Error(), "is not a WireGuard interface") {
		t.Fatalf("second down: %v", err)
	}
	if r, err := ts.Route(ctx, "10.9.0.1"); err != nil || r.Tunnel != "" {
		t.Fatalf("down, still routed: %+v %v", r, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(saved) != 2 || fmt.Sprint(saved[0]) != "[{wg0 /home/herdr-chromeos/.config/wireguard/wg0.conf}]" || len(saved[1]) != 0 {
		t.Fatalf("saved: %v", saved)
	}
}

// TestResume brings up what was kept, each from its file; a file gone is
// logged and no longer kept.
func TestResume(t *testing.T) {
	client, _ := GenKey()
	p := newPeer(t, client.PublicKey())
	d := &dialer{}
	var last []Kept
	ts := New(Options{DialUDP: d.dial, Save: func(k []Kept) { last = k }})
	t.Cleanup(ts.Close)
	files := map[string]string{
		"/h/.config/wireguard/wg0.conf": fmt.Sprintf("[Interface]\nPrivateKey = %s\nAddress = 10.9.0.2/32\n[Peer]\nPublicKey = %s\nEndpoint = %s\nAllowedIPs = 10.9.0.1/32\n", client, p.pub, p.endpoint),
	}
	ts.Resume([]Kept{{"wg0", "/h/.config/wireguard/wg0.conf"}, {"gone", "/h/.config/wireguard/gone.conf"}}, func(path string) (string, bool, error) {
		s, ok := files[path]
		return s, ok, nil
	})
	if fmt.Sprint(last) != "[{wg0 /h/.config/wireguard/wg0.conf}]" {
		t.Fatalf("kept: %v", last)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	c, err := ts.Dial(ctx, "10.9.0.1", 22)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if got := readLine(t, c); got != "hello from the peer" {
		t.Fatalf("got %q", got)
	}
}
