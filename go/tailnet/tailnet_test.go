package tailnet

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
)

// A whole tailnet on loopback, from the tailscale module's own test helpers
// (testcontrol, an in-process DERP, a tsnet peer with an SSH server on its
// port 22), as tailscale.com/tstest/integration/jswasmtest does. No real
// tailnet and no sign-in: control asks for a login whose URL the test
// completes itself.
type world struct {
	url     string
	control *testcontrol.Server
	peerIP  string
	signer  ssh.Signer
}

func newWorld(t *testing.T) *world {
	derpMap := integration.RunDERPAndSTUN(t, func(string, ...any) {}, "127.0.0.1")
	control := &testcontrol.Server{DERPMap: derpMap, Logf: func(string, ...any) {}, AllOnline: true, MagicDNSDomain: "tail-test.ts.net"}
	mux := http.NewServeMux()
	mux.Handle("/", control)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	control.HTTPTestServer = srv

	_, clientPriv, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(clientPriv)
	peer := &tsnet.Server{Dir: t.TempDir(), ControlURL: srv.URL, Hostname: "sshpeer", Ephemeral: true, Logf: func(string, ...any) {}, Store: new(mem.Store)}
	t.Cleanup(func() { peer.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	st, err := peer.Up(ctx)
	if err != nil {
		t.Fatalf("peer up: %v", err)
	}
	ln, err := peer.Listen("tcp", ":22")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	serveSSH(ln, signer.PublicKey())
	// From here on a new device signs in at a URL, as on Tailscale's own server.
	control.RequireAuth = true
	return &world{url: srv.URL, control: control, peerIP: st.TailscaleIPs[0].String(), signer: signer}
}

// serveSSH answers each exec with "ran: <command>".
func serveSSH(ln net.Listener, client ssh.PublicKey) {
	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	host, _ := ssh.NewSignerFromKey(hostPriv)
	cfg := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		if string(k.Marshal()) == string(client.Marshal()) {
			return nil, nil
		}
		return nil, errors.New("unknown key")
	}}
	cfg.AddHostKey(host)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					ch, creqs, _ := nc.Accept()
					go func() {
						for r := range creqs {
							if r.Type != "exec" {
								r.Reply(false, nil)
								continue
							}
							n := binary.BigEndian.Uint32(r.Payload)
							r.Reply(true, nil)
							fmt.Fprintf(ch, "ran: %s\n", r.Payload[4:4+n])
							ch.SendRequest("exit-status", false, []byte{0, 0, 0, 0})
							ch.Close()
						}
					}()
				}
			}()
		}
	}()
}

// kept is what the app's IndexedDB would hold.
type kept struct {
	mu sync.Mutex
	m  map[string][]byte
}

func (k *kept) save(key string, v []byte) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.m == nil {
		k.m = map[string][]byte{}
	}
	if v == nil {
		delete(k.m, key)
		return
	}
	k.m[key] = v
}

func (k *kept) copy() map[string][]byte {
	k.mu.Lock()
	defer k.mu.Unlock()
	out := map[string][]byte{}
	for key, v := range k.m {
		out[key] = v
	}
	return out
}

func sshRun(t *testing.T, ctx context.Context, d *Device, host string, w *world) string {
	t.Helper()
	conn, err := d.Dial(ctx, host, 22)
	if err != nil {
		t.Fatalf("dial %s: %v", host, err)
	}
	c, err := sshlink.Open(ctx, conn, sshlink.Config{Address: host + ":22", User: "tester", Signers: []ssh.Signer{w.signer}, CheckHostKey: func(sshlink.HostKey) error { return nil }})
	if err != nil {
		t.Fatalf("ssh %s: %v", host, err)
	}
	defer c.Close()
	e, err := c.Exec(ctx, "hc connect")
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 64)
	n, _ := e.Read(buf)
	return string(buf[:n])
}

func TestDevice(t *testing.T) {
	w := newWorld(t)
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	var k kept
	d := New(NewStore(nil, k.save), nil)
	defer d.Release()

	if s := d.Status(); s.State != "NoState" {
		t.Fatalf("a new device: %q", s.State)
	}
	if _, err := d.Dial(ctx, w.peerIP, 22); !errors.Is(err, ErrNotUp) {
		t.Fatalf("dial before up: %v", err)
	}
	if _, ok := d.Routes(w.peerIP); ok {
		t.Fatal("a tailnet address routes before the device is up")
	}

	var urls []string
	err := d.Up(ctx, Options{ControlURL: w.url}, func(u string) {
		urls = append(urls, u)
		// The person signs in at the URL.
		if !w.control.CompleteAuth(u) {
			t.Errorf("control does not know %q", u)
		}
	}, nil)
	if err != nil {
		t.Fatalf("up: %v", err)
	}
	if len(urls) != 1 || !strings.Contains(urls[0], "/auth/") {
		t.Fatalf("login URLs: %q", urls)
	}
	s := d.Status()
	if s.State != "Running" || s.Self.Name != DefaultHostname || len(s.Self.IPs) == 0 {
		t.Fatalf("status: %+v", s)
	}
	if len(s.Peers) != 1 || s.Peers[0].Name != "sshpeer" || s.Peers[0].DNS != "sshpeer.tail-test.ts.net" || s.Peers[0].IPs[0] != w.peerIP {
		t.Fatalf("peers: %+v", s.Peers)
	}

	for _, host := range []string{"sshpeer", "sshpeer.tail-test.ts.net", "SSHPEER.tail-test.ts.net.", w.peerIP} {
		if ip, ok := d.Routes(host); !ok || ip.String() != w.peerIP {
			t.Fatalf("Routes(%q) = %v, %v", host, ip, ok)
		}
	}
	for _, host := range []string{"example.com", "127.0.0.1", "other", "192.168.1.5"} {
		if _, ok := d.Routes(host); ok {
			t.Fatalf("Routes(%q) through the tailnet", host)
		}
	}
	if got := sshRun(t, ctx, d, "sshpeer", w); got != "ran: hc connect\n" {
		t.Fatalf("ssh by name: %q", got)
	}

	// tailscale ping and netcheck: a disco ping answers with the peer's name and a path; this
	// device's own address is local; netcheck reports the test DERP region.
	if _, err := d.Ping(ctx, "nowhere"); err == nil {
		t.Fatal("a ping to a name outside the tailnet")
	}
	pr, err := d.Ping(ctx, "sshpeer")
	if err != nil || pr.Err != "" || pr.NodeName != "sshpeer" || pr.NodeIP != w.peerIP || (pr.Endpoint == "") == (pr.DERP == "") {
		t.Fatalf("ping sshpeer: %+v, %v", pr, err)
	}
	if pr, err := d.Ping(ctx, s.Self.IPs[0]); err != nil || !pr.IsLocal {
		t.Fatalf("ping of this device: %+v, %v", pr, err)
	}
	nr, err := d.Netcheck(ctx)
	if err != nil || nr.Time.IsZero() || len(nr.Latency) == 0 || nr.Latency[0].Code == "" {
		t.Fatalf("netcheck: %+v, %v", nr, err)
	}

	// The window hidden for long: the node goes, and the next dial brings it back.
	d.Release()
	if s := d.Status(); s.State != "Stopped" {
		t.Fatalf("released: %q", s.State)
	}
	if got := sshRun(t, ctx, d, w.peerIP, w); got != "ran: hc connect\n" {
		t.Fatalf("ssh after a release: %q", got)
	}

	// An update or a reload: a new device from what was kept is the same device, with no login.
	d.Release()
	d2 := New(NewStore(k.copy(), k.save), nil)
	defer d2.Release()
	if !d2.Joined() {
		t.Fatal("the kept device does not count as up")
	}
	if err := d2.Resume(); err != nil {
		t.Fatal(err)
	}
	if got := sshRun(t, ctx, d2, "sshpeer", w); got != "ran: hc connect\n" {
		t.Fatalf("ssh from kept state: %q", got)
	}
	if ip := d2.Status().Self.IPs[0]; ip != s.Self.IPs[0] {
		t.Fatalf("kept device came back as %s, was %s", ip, s.Self.IPs[0])
	}

	// Down: kept, but nothing goes through it, and it does not start by itself.
	if err := d2.Down(); err != nil {
		t.Fatal(err)
	}
	if d2.Joined() {
		t.Fatal("down, but still joined")
	}
	if _, err := d2.Dial(ctx, "sshpeer", 22); !errors.Is(err, ErrNotUp) {
		t.Fatalf("dial when down: %v", err)
	}
	if New(NewStore(k.copy(), nil), nil).Joined() {
		t.Fatal("a device brought down starts again by itself")
	}
	// Up again: no login needed.
	if err := d2.Up(ctx, Options{}, func(u string) { t.Errorf("asked to log in again: %q", u) }, nil); err != nil {
		t.Fatal(err)
	}
	if got := sshRun(t, ctx, d2, "sshpeer", w); got != "ran: hc connect\n" {
		t.Fatalf("ssh after down and up: %q", got)
	}

	// Logout: the device is forgotten, here and in what was kept.
	if err := d2.Logout(ctx); err != nil {
		t.Fatal(err)
	}
	if s := d2.Status(); s.State != "NoState" {
		t.Fatalf("logged out: %q", s.State)
	}
	if len(k.copy()) != 0 {
		t.Fatalf("logged out, still kept: %v", len(k.copy()))
	}
}
