// Command testtailnet is a whole tailnet on loopback for the app's tests,
// from the tailscale module's own test helpers: a coordination server
// (testcontrol, with MagicDNS), a DERP server with WebSocket support over
// TLS (self-signed: the browser runs with --ignore-certificate-errors) and
// STUN on loopback UDP, so devices find their endpoints and go direct, and
// one peer whose port 22 is forwarded to an SSH server given with -ssh (the
// tests' testsshd). A new device signs in at a URL, as on Tailscale's own
// server; GET /test/complete?url=URL signs it in.
//
// It prints one JSON line, {"control", "peer", "peerIP"}, and runs until its
// stdin closes.
package main

import (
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
	derp.Config.TLSNextProto = make(map[string]func(*http.Server, *tls.Conn, http.Handler))
	derp.StartTLS()
	stunPort, err := serveSTUN()
	if err != nil {
		log.Fatal(err)
	}
	derpMap := &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{1: {
		RegionID: 1, RegionCode: "test",
		Nodes: []*tailcfg.DERPNode{{
			Name: "t1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none",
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
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST")
			w.Header().Set("Access-Control-Allow-Headers", "*")
			return
		}
		mux.ServeHTTP(w, r)
	}))
	control.ExplicitBaseURL = srv.URL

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

	line, _ := json.Marshal(map[string]string{"control": srv.URL, "peer": *peerName, "peerIP": st.TailscaleIPs[0].String()})
	fmt.Println(string(line))
	io.Copy(io.Discard, os.Stdin)
	peer.Close()
	srv.Close()
	derp.Close()
	d.Close()
}

// serveSTUN answers STUN binding requests on loopback UDP with where they came from, as a DERP server's STUN does.
func serveSTUN() (int, error) {
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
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
