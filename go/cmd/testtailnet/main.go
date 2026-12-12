// Command testtailnet is a whole tailnet on loopback for the app's tests,
// from the tailscale module's own test helpers: a coordination server
// (testcontrol, with MagicDNS), a DERP server with WebSocket support over
// TLS (self-signed: the browser runs with --ignore-certificate-errors) and
// STUN on loopback UDP, so devices find their endpoints and go direct, and
// one peer whose port 22 is forwarded to an SSH server given with -ssh (the
// tests' testsshd). A new device signs in at a URL, as on Tailscale's own
// server; GET /test/complete?url=URL signs it in.
//
// With -stun6 ADDR, STUN also answers on [ADDR]:port and the DERP node
// lists ADDR as its IPv6, so devices with IPv6 find their IPv6 endpoints
// (tests/e2e/tailnet6.ts); -stun-port fixes the port, both families.
// -control-tls ADDR serves the coordination server over TLS there, for an
// installed IWA, whose policy connects to https: and wss: only.
//
// It prints one JSON line, {"control", "peer", "peerIP"}, and runs until its
// stdin closes. A line "stall" on stdin makes every DERP and coordination
// connection opened since that line was printed (the page's, not the
// peer's) silently dead: open, and carrying nothing either way, as a TCP
// connection whose path went away during a sleep (tests/e2e/tailnet-sleep.ts).
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/derp/derpserver"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/net/stun"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
)

func main() {
	sshAddr := flag.String("ssh", "", "the SSH server the peer's port 22 forwards to")
	peerName := flag.String("peer", "devbox", "the peer's name in the tailnet")
	verbose := flag.Bool("v", false, "log tailscale's own lines to stderr")
	stun6 := flag.String("stun6", "", "an IPv6 address STUN also answers on, the DERP node's IPv6 (default: none)")
	stunPortFlag := flag.Int("stun-port", 0, "STUN's port, IPv4 and IPv6 (default: any)")
	controlTLS := flag.String("control-tls", "", "serve the coordination server over TLS (self-signed) on this address, e.g. 127.0.0.1:443, as an installed IWA's policy needs (default: plain HTTP, any port)")
	flag.Parse()
	if *sshAddr == "" {
		log.Fatal("testtailnet: -ssh host:port is needed")
	}
	logf := func(string, ...any) {}
	if *verbose {
		logf = log.Printf
	}

	// The peer's sockets as they are, not bound to the default route's interface (netns does that on
	// Linux), so its UDP reaches the loopback STUN server and the page's relay.
	netns.SetEnabled(false)
	d := derpserver.New(key.NewNode(), logf)
	derp := httptest.NewUnstartedServer(derpserver.AddWebSocketSupport(d, derpserver.Handler(d)))
	derp.Listener = stalls.wrap(derp.Listener)
	derp.Config.TLSNextProto = make(map[string]func(*http.Server, *tls.Conn, http.Handler))
	derp.StartTLS()
	stunPort, err := serveSTUN("udp4", "127.0.0.1", *stunPortFlag)
	if err != nil {
		log.Fatal(err)
	}
	ipv6 := "none"
	if *stun6 != "" {
		if _, err := serveSTUN("udp6", *stun6, stunPort); err != nil {
			log.Fatal(err)
		}
		ipv6 = *stun6
	}
	derpMap := &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{1: {
		RegionID: 1, RegionCode: "test",
		Nodes: []*tailcfg.DERPNode{{
			Name: "t1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: ipv6,
			STUNPort: stunPort, DERPPort: derp.Listener.Addr().(*net.TCPAddr).Port, InsecureForTests: true,
		}},
	}}}

	control := &testcontrol.Server{DERPMap: derpMap, Logf: logf, AllOnline: true, MagicDNSDomain: "tail-test.ts.net"}
	mux := http.NewServeMux()
	mux.HandleFunc("/test/complete", func(w http.ResponseWriter, r *http.Request) {
		if !control.CompleteAuth(r.URL.Query().Get("url")) {
			http.Error(w, "no such login", http.StatusNotFound)
			return
		}
		io.WriteString(w, "signed in\n")
	})
	mux.Handle("/", control)
	// The page's fetch of /key is cross-origin, as Tailscale's own server allows it.
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST")
			w.Header().Set("Access-Control-Allow-Headers", "*")
			return
		}
		mux.ServeHTTP(w, r)
	}))
	srv.Listener = stalls.wrap(srv.Listener)
	srv.Start()
	control.ExplicitBaseURL = srv.URL
	pageControl := srv.URL
	if *controlTLS != "" {
		// The page's way in, beside the peer's plain one: the same server over TLS.
		ln, err := net.Listen("tcp", *controlTLS)
		if err != nil {
			log.Fatal(err)
		}
		tlsSrv := httptest.NewUnstartedServer(srv.Config.Handler)
		tlsSrv.Listener.Close()
		tlsSrv.Listener = stalls.wrap(ln)
		tlsSrv.StartTLS()
		defer tlsSrv.Close()
		// On 443 the URL has no port: the wasm's Noise WebSocket always goes to 443 over TLS.
		pageControl = strings.TrimSuffix(tlsSrv.URL, ":443")
		// Login links on the page's own scheme: Tailscale passes an http: one on only from an http: server.
		control.ExplicitBaseURL = pageControl
	}

	dir, err := os.MkdirTemp("", "testtailnet")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(dir)
	peer := &tsnet.Server{Dir: dir, ControlURL: srv.URL, Hostname: *peerName, Ephemeral: true, Logf: logf, Store: new(mem.Store)}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	st, err := peer.Up(ctx)
	cancel()
	if err != nil {
		log.Fatalf("testtailnet: the peer did not come up: %v", err)
	}
	ln, err := peer.Listen("tcp", ":22")
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				up, err := net.Dial("tcp", *sshAddr)
				if err != nil {
					return
				}
				defer up.Close()
				go io.Copy(up, c)
				io.Copy(c, up)
			}()
		}
	}()
	// From here on a new device signs in at a URL.
	control.RequireAuth = true

	line, _ := json.Marshal(map[string]string{"control": pageControl, "peer": *peerName, "peerIP": st.TailscaleIPs[0].String()})
	stalls.ready.Store(true)
	fmt.Println(string(line))
	for in := bufio.NewScanner(os.Stdin); in.Scan(); {
		if strings.TrimSpace(in.Text()) == "stall" {
			stalls.stall()
		}
	}
	// Stalled connections never end, so the servers are not closed: exiting ends them.
	peer.Close()
	os.RemoveAll(dir)
	os.Exit(0)
}

// serveSTUN answers STUN binding requests on host:port (0: any) with where they came from, as a DERP server's STUN does.
func serveSTUN(network, host string, port int) (int, error) {
	pc, err := net.ListenPacket(network, net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return 0, err
	}
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			tx, err := stun.ParseBindingRequest(buf[:n])
			if err != nil {
				continue
			}
			pc.WriteTo(stun.Response(tx, from.(*net.UDPAddr).AddrPort()), from)
		}
	}()
	return pc.LocalAddr().(*net.UDPAddr).Port, nil
}

// stalls holds the connections the DERP and coordination servers accepted.
var stalls stallSet

type stallSet struct {
	ready atomic.Bool // the peer is up: connections from here on are the page's
	mu    sync.Mutex
	conns []*stallConn
}

func (s *stallSet) wrap(ln net.Listener) net.Listener { return stallListener{ln, s} }

// stall makes the page's connections open now silently dead; new ones work.
func (s *stallSet) stall() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.conns {
		c.dead.Store(true)
	}
	log.Printf("testtailnet: stalled %d connections", len(s.conns))
	s.conns = nil
}

type stallListener struct {
	net.Listener
	s *stallSet
}

func (l stallListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil || !l.s.ready.Load() {
		return c, err
	}
	sc := &stallConn{Conn: c, closed: make(chan struct{})}
	l.s.mu.Lock()
	l.s.conns = append(l.s.conns, sc)
	l.s.mu.Unlock()
	return sc, nil
}

// stallConn, once dead, drops what either side sends and never closes the
// socket, so the browser sees neither data nor an end.
type stallConn struct {
	net.Conn
	dead   atomic.Bool
	once   sync.Once
	closed chan struct{}
}

func (c *stallConn) Read(p []byte) (int, error) {
	for {
		n, err := c.Conn.Read(p)
		if !c.dead.Load() {
			return n, err
		}
		if err != nil {
			<-c.closed
			return 0, err
		}
	}
}

func (c *stallConn) Write(p []byte) (int, error) {
	if c.dead.Load() {
		return len(p), nil
	}
	return c.Conn.Write(p)
}

func (c *stallConn) Close() error {
	if c.dead.Load() {
		c.once.Do(func() { close(c.closed) })
		return nil // the socket stays open: the browser never hears an end
	}
	return c.Conn.Close()
}
