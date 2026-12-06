// Package e2e runs a whole tailnet on loopback, from the tailscale module's
// own test helpers (testcontrol, an in-process DERP with WebSocket support,
// a tsnet peer), as tailscale.com/tstest/integration/jswasmtest does, and
// checks that go/sshlink reaches an SSH server on the peer through tsnode:
// natively, and in Chromium with the spike's wasm (DERP over WebSocket,
// control's Noise over WebSocket, no UDP).
//
//	go test ./e2e -v                                   # native only
//	CHROME_BIN=... go test ./e2e -v -wasm=<spike.wasm> -wasmexec=<wasm_exec.js>
//
// No real tailnet, no sign-in: the auth key is a made-up string that the
// test control server alone accepts.
package e2e

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"github.com/chromedp/cdproto/network"
	"github.com/chromedp/cdproto/performance"
	"github.com/chromedp/chromedp"
	"golang.org/x/crypto/ssh"
	"herdr-chromeos/spike/networks/tailscale/tsnode"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
)

var (
	wasmPath     = flag.String("wasm", "", "the spike's wasm; empty skips the browser case")
	wasmExecPath = flag.String("wasmexec", "", "wasm_exec.js of the Go that built it")
	idleFor      = flag.Duration("idle", 0, "also measure the idle cost for this long")
	verbose      = flag.Bool("verbose-ts", false, "print the tailscale logs")
)

const authKey = "tskey-spike-not-a-real-key"

type world struct {
	url        string // the control server, also the page's origin
	peer       string // the peer's sshd, tailnet-ip:22
	hostKey    string // its fingerprint
	clientPEM  []byte
	controlSrv *testcontrol.Server
}

func logf(t *testing.T) func(string, ...any) {
	if *verbose {
		return t.Logf
	}
	return func(string, ...any) {}
}

func newWorld(t *testing.T) *world {
	derpMap := integration.RunDERPAndSTUN(t, logf(t), "127.0.0.1")
	control := &testcontrol.Server{DERPMap: derpMap, Logf: logf(t), RequireAuthKey: authKey, AllOnline: true}

	_, clientPriv, _ := ed25519.GenerateKey(rand.Reader)
	block, err := ssh.MarshalPrivateKey(clientPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	clientPEM := pem.EncodeToMemory(block)
	clientSigner, _ := ssh.NewSignerFromKey(clientPriv)

	mux := http.NewServeMux()
	for _, p := range []string{"/key", "/ts2021", "/machine/", "/c2n/"} {
		mux.Handle(p, control)
	}
	mux.HandleFunc("/page.html", func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, "page.html") })
	mux.HandleFunc("/client-key", func(w http.ResponseWriter, r *http.Request) { w.Write(clientPEM) })
	if *wasmPath != "" {
		mux.HandleFunc("/spike.wasm", func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, *wasmPath) })
		mux.HandleFunc("/wasm_exec.js", func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, *wasmExecPath) })
	}
	mux.HandleFunc("/", http.NotFound)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	peer := &tsnet.Server{Dir: t.TempDir(), ControlURL: srv.URL, AuthKey: authKey, Hostname: "sshpeer", Ephemeral: true, Logf: logf(t), Store: new(mem.Store)}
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
	fp := serveSSH(t, ln, clientSigner.PublicKey())
	return &world{url: srv.URL, peer: net.JoinHostPort(st.TailscaleIPs[0].String(), "22"), hostKey: fp, clientPEM: clientPEM, controlSrv: control}
}

// serveSSH answers each exec with "ran: <command>" and status 0, for the one
// client key; it returns the host key's fingerprint.
func serveSSH(t *testing.T, ln net.Listener, client ssh.PublicKey) string {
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
							cmd := string(r.Payload[4 : 4+n])
							r.Reply(true, nil)
							if m, ok := strings.CutPrefix(cmd, "bulk "); ok { // N MiB of zeros, for throughput
								mib, _ := strconv.Atoi(m)
								io.CopyN(ch, zeros{}, int64(mib)<<20)
							} else {
								fmt.Fprintf(ch, "ran: %s\n", cmd)
							}
							ch.SendRequest("exit-status", false, []byte{0, 0, 0, 0})
							ch.Close()
						}
					}()
				}
			}()
		}
	}()
	return sshlink.Fingerprint(host.PublicKey())
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func TestNative(t *testing.T) {
	w := newWorld(t)
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	t.Run("needs an auth key", func(t *testing.T) {
		n, err := tsnode.Start(tsnode.Config{ControlURL: w.url, Hostname: "nokey", Store: new(mem.Store), Logf: logf(t)})
		if err != nil {
			t.Fatal(err)
		}
		defer n.Close()
		err = n.WaitRunning(ctx, 2*time.Second)
		if !errors.Is(err, tsnode.ErrNeedsLogin) {
			t.Fatalf("got %v, want ErrNeedsLogin", err)
		}
		t.Logf("without an auth key: %v (state %v)", err, n.State())
	})

	t.Run("ssh over the tailnet", func(t *testing.T) {
		store := new(mem.Store)
		start := time.Now()
		n, err := tsnode.Start(tsnode.Config{ControlURL: w.url, AuthKey: authKey, Hostname: "herdr-native", Store: store, Logf: logf(t)})
		if err != nil {
			t.Fatal(err)
		}
		defer n.Close()
		if err := n.WaitRunning(ctx, 5*time.Second); err != nil {
			t.Fatal(err)
		}
		t.Logf("running after %v, self %v", time.Since(start).Round(time.Millisecond), n.Addresses())
		conn, err := n.Dial(ctx, w.peer)
		if err != nil {
			t.Fatal(err)
		}
		c, err := sshlink.Open(ctx, conn, sshlink.Config{
			Address: w.peer, User: "herdr", PrivateKey: w.clientPEM,
			CheckHostKey: func(k sshlink.HostKey) error {
				if k.Fingerprint != w.hostKey {
					return errors.New("wrong host key")
				}
				return nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		e, err := c.Exec(ctx, "hc connect")
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(e)
		if err := e.Wait(); err != nil {
			t.Fatal(err)
		}
		if string(b) != "ran: hc connect\n" {
			t.Fatalf("got %q", b)
		}
		t.Logf("ssh exec over the tailnet after %v: %q", time.Since(start).Round(time.Millisecond), b)
		keys := []string{}
		for _, k := range []string{"_machinekey", "_current-profile", "_profiles"} {
			if v, err := store.ReadState(ipn.StateKey(k)); err == nil && len(v) > 0 {
				keys = append(keys, k)
			}
		}
		t.Logf("state keys written: %v", keys)
	})
}

func TestBrowser(t *testing.T) {
	bin := os.Getenv("CHROME_BIN")
	if *wasmPath == "" || bin == "" {
		t.Skip("needs -wasm, -wasmexec and CHROME_BIN")
	}
	w := newWorld(t)
	opts := append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(bin),
		chromedp.Flag("headless", "new"), chromedp.Flag("no-sandbox", true),
		chromedp.Flag("ignore-certificate-errors", true)) // the test DERP's self-signed cert
	alloc, cancelAlloc := chromedp.NewExecAllocator(t.Context(), opts...)
	defer cancelAlloc()
	browser, cancelBrowser := chromedp.NewContext(alloc)
	defer cancelBrowser()
	// Start the browser on this context: the first Run's context owns it.
	if err := chromedp.Run(browser); err != nil {
		t.Fatal(err)
	}
	// pageLog prints the Go log lines the page kept (window.spikeLog).
	pageLog := func() {
		var lines []string
		chromedp.Run(browser, chromedp.Evaluate("(window.spikeLog || []).slice(-80)", &lines))
		t.Logf("the page's last log lines:\n%s", strings.Join(lines, "\n"))
	}

	run := func(name string, q url.Values) map[string]any {
		t.Helper()
		ctx, cancel := context.WithTimeout(browser, 120*time.Second)
		defer cancel()
		var done bool
		var res map[string]any
		var errStr string
		var keys []string
		start := time.Now()
		if err := chromedp.Run(ctx,
			chromedp.Navigate(w.url+"/page.html?"+q.Encode()),
			chromedp.Poll("window.spike && window.spike.done", &done, chromedp.WithPollingTimeout(100*time.Second)),
			chromedp.Evaluate("window.spike.result", &res),
			chromedp.Evaluate("window.spike.error || ''", &errStr),
			chromedp.Evaluate("window.spike.keys", &keys),
		); err != nil {
			var page string
			chromedp.Run(browser, chromedp.Evaluate(`location.href + " " + JSON.stringify(window.spike)`, &page))
			pageLog()
			t.Fatalf("%s: %v; page: %s", name, err, page)
		}
		if errStr != "" {
			pageLog()
			t.Fatalf("%s: %s", name, errStr)
		}
		t.Logf("%s (%v in all): %v; state keys in localStorage: %v", name, time.Since(start).Round(time.Millisecond), res, keys)
		return res
	}
	base := url.Values{"controlURL": {w.url}, "target": {w.peer}, "user": {"herdr"}, "hostKey": {w.hostKey}, "command": {"hc connect"}}
	with := func(kv ...string) url.Values {
		q := url.Values{}
		for k, v := range base {
			q[k] = v
		}
		for i := 0; i < len(kv); i += 2 {
			q.Set(kv[i], kv[i+1])
		}
		return q
	}

	res := run("no auth key, empty storage", with("clear", "1", "hostname", "herdr-nokey"))
	if res["needsLogin"] != true {
		t.Fatalf("want needsLogin, got %v", res)
	}
	res = run("auth key", with("clear", "1", "hostname", "herdr-browser", "authKey", authKey, "bulkMiB", "16"))
	if !strings.HasPrefix(fmt.Sprint(res["output"]), "ran: hc connect") {
		t.Fatalf("got %v", res)
	}
	self := res["self"]

	// testcontrol asks for the auth key on every RegisterRequest, even from a
	// node key it knows; Tailscale's coordination server takes a known,
	// unexpired node key without one. Lift the requirement (as that server
	// would treat this node) and check the node comes back as itself, from
	// the state kept in localStorage alone.
	w.controlSrv.RequireAuthKey = ""
	res = run("after a reload, no auth key, the kept state", with("hostname", "herdr-browser"))
	if !strings.HasPrefix(fmt.Sprint(res["output"]), "ran: hc connect") {
		t.Fatalf("got %v", res)
	}
	if res["self"] != self {
		t.Fatalf("came back as %v, was %v: not the same node", res["self"], self)
	}

	// Idle cost: the node Running and one SSH connection open, nothing
	// typed, for *idleFor: main-thread busy time (as docs/power.md counts
	// it) and WebSocket frames (DERP and control).
	if *idleFor == 0 {
		return
	}
	var sent, recv int
	var mu sync.Mutex
	chromedp.ListenTarget(browser, func(ev any) {
		mu.Lock()
		defer mu.Unlock()
		switch ev.(type) {
		case *network.EventWebSocketFrameSent:
			sent++
		case *network.EventWebSocketFrameReceived:
			recv++
		}
	})
	busy := func() float64 {
		var v float64
		chromedp.Run(browser, chromedp.ActionFunc(func(ctx context.Context) error {
			ms, err := performance.GetMetrics().Do(ctx)
			for _, m := range ms {
				if m.Name == "TaskDuration" {
					v = m.Value
				}
			}
			return err
		}))
		return v
	}
	var holding bool
	q := with("hostname", "herdr-browser", "holdSeconds", fmt.Sprint(idleFor.Seconds()+15))
	if err := chromedp.Run(browser, network.Enable(), performance.Enable(),
		chromedp.Navigate(w.url+"/page.html?"+q.Encode()),
		chromedp.Poll("window.spikeHolding === true", &holding, chromedp.WithPollingTimeout(60*time.Second)),
	); err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Second) // past the connection's first exchanges
	mu.Lock()
	sent, recv = 0, 0
	mu.Unlock()
	b0 := busy()
	time.Sleep(*idleFor)
	b1 := busy()
	mu.Lock()
	s := idleFor.Seconds()
	t.Logf("idle for %v, node Running and SSH open: main thread %.2f%% of a core; WebSocket frames %.2f/s up, %.2f/s down",
		*idleFor, 100*(b1-b0)/s, float64(sent)/s, float64(recv)/s)
	mu.Unlock()
}
