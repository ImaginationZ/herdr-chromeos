// Package e2e runs a WireGuard peer in-process (wireguard-go with its
// netstack, an SSH server on its tunnel address) and checks that wgnode
// reaches it, with go/sshlink on top: natively over UDP and over the
// WebSocket stand-in for Direct Sockets UDP, and in Chromium over the
// latter. No real server; the keys are made for the test.
//
//	go test ./e2e -v
//	CHROME_BIN=... go test ./e2e -v -wasm=<spike-wg.wasm> -wasmexec=<wasm_exec.js>
package e2e

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"github.com/chromedp/chromedp"
	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/ssh"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
	"herdr-chromeos/spike/networks/wireguard/wgnode"
	"herdr-chromeos/spike/networks/wireguard/wsdgram"
)

var (
	wasmPath     = flag.String("wasm", "", "the spike's wasm; empty skips the browser case")
	wasmExecPath = flag.String("wasmexec", "", "wasm_exec.js of the Go that built it")
	bulkMiB      = flag.Int("bulk", 16, "MiB to stream through the tunnel for the throughput line")
)

func keyPair() (priv, pub string) {
	var k [32]byte
	rand.Read(k[:])
	k[0] &= 248
	k[31] = (k[31] & 127) | 64
	p, _ := curve25519.X25519(k[:], curve25519.Basepoint)
	return base64.StdEncoding.EncodeToString(k[:]), base64.StdEncoding.EncodeToString(p)
}

func hexKey(b string) string {
	d, _ := base64.StdEncoding.DecodeString(b)
	return hex.EncodeToString(d)
}

type world struct {
	udpAddr          string // the peer's WireGuard port
	relay            string // ws:// URL of the WebSocket-to-UDP relay
	peerPub          string
	clientPriv       string
	sshAddr, hostKey string // inside the tunnel
	clientPEM        []byte
}

func newWorld(t *testing.T) *world {
	sPriv, sPub := keyPair()
	cPriv, cPub := keyPair()
	tdev, tnet, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("10.9.0.1")}, nil, 1420)
	if err != nil {
		t.Fatal(err)
	}
	dev := device.NewDevice(tdev, conn.NewDefaultBind(), device.NewLogger(device.LogLevelError, "server: "))
	l, _ := net.ListenPacket("udp", "127.0.0.1:0")
	port := l.LocalAddr().(*net.UDPAddr).Port
	l.Close()
	if err := dev.IpcSet(fmt.Sprintf("private_key=%s\nlisten_port=%d\npublic_key=%s\nallowed_ip=10.9.0.2/32\n", hexKey(sPriv), port, hexKey(cPub))); err != nil {
		t.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(dev.Close)

	_, cpriv, _ := ed25519.GenerateKey(rand.Reader)
	block, _ := ssh.MarshalPrivateKey(cpriv, "")
	csigner, _ := ssh.NewSignerFromKey(cpriv)
	ln, err := tnet.ListenTCP(&net.TCPAddr{IP: net.ParseIP("10.9.0.1"), Port: 22})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	w := &world{udpAddr: fmt.Sprintf("127.0.0.1:%d", port), peerPub: sPub, clientPriv: cPriv, sshAddr: "10.9.0.1:22",
		clientPEM: pem.EncodeToMemory(block), hostKey: serveSSH(ln, csigner.PublicKey())}
	relay := httptest.NewServer(wsdgram.Relay(w.udpAddr))
	t.Cleanup(relay.Close)
	w.relay = "ws" + strings.TrimPrefix(relay.URL, "http")
	return w
}

// serveSSH answers "bulk N" with N MiB of zeros and any other exec with
// "ran: <command>", for one client key; it returns the host key's
// fingerprint.
func serveSSH(ln net.Listener, client ssh.PublicKey) string {
	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	host, _ := ssh.NewSignerFromKey(hostPriv)
	cfg := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		if bytes.Equal(k.Marshal(), client.Marshal()) {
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
							if m, ok := strings.CutPrefix(cmd, "bulk "); ok {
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

// udpSocket is a Datagrams over a connected UDP socket, natively.
type udpSocket struct{ net.Conn }

func (u udpSocket) ReadPacket(p []byte) (int, error) { return u.Read(p) }
func (u udpSocket) WritePacket(p []byte) error       { _, err := u.Write(p); return err }

func (w *world) run(t *testing.T, s wgnode.Datagrams) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	n, err := wgnode.Start(wgnode.Config{PrivateKey: w.clientPriv, Address: netip.MustParseAddr("10.9.0.2"), PeerKey: w.peerPub,
		AllowedIPs: []string{"10.9.0.0/24"}, KeepAlive: 25, Socket: s})
	if err != nil {
		t.Fatal(err)
	}
	defer n.Close()
	start := time.Now()
	c, err := n.Dial(ctx, w.sshAddr)
	if err != nil {
		t.Fatal(err)
	}
	cl, err := sshlink.Open(ctx, c, sshlink.Config{Address: w.sshAddr, User: "herdr", PrivateKey: w.clientPEM,
		CheckHostKey: func(k sshlink.HostKey) error {
			if k.Fingerprint != w.hostKey {
				return errors.New("wrong host key")
			}
			return nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	e, err := cl.Exec(ctx, "hc connect")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(e)
	if e.Wait() != nil || string(b) != "ran: hc connect\n" {
		t.Fatalf("got %q", b)
	}
	t.Logf("ssh exec through the tunnel in %v", time.Since(start).Round(time.Millisecond))
	start = time.Now()
	e, err = cl.Exec(ctx, fmt.Sprintf("bulk %d", *bulkMiB))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.Copy(io.Discard, e)
	e.Wait()
	t.Logf("%d MiB down through SSH in the tunnel: %.1f MB/s", got>>20, float64(got)/time.Since(start).Seconds()/1e6)
}

func TestNative(t *testing.T) {
	w := newWorld(t)
	t.Run("udp", func(t *testing.T) {
		u, err := net.Dial("udp", w.udpAddr)
		if err != nil {
			t.Fatal(err)
		}
		w.run(t, udpSocket{u})
	})
	t.Run("websocket relay", func(t *testing.T) {
		s, err := wsdgram.Dial(t.Context(), w.relay)
		if err != nil {
			t.Fatal(err)
		}
		w.run(t, s)
	})
}

func TestBrowser(t *testing.T) {
	bin := os.Getenv("CHROME_BIN")
	if *wasmPath == "" || bin == "" {
		t.Skip("needs -wasm, -wasmexec and CHROME_BIN")
	}
	w := newWorld(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/page.html", func(rw http.ResponseWriter, r *http.Request) { http.ServeFile(rw, r, "page.html") })
	mux.HandleFunc("/spike.wasm", func(rw http.ResponseWriter, r *http.Request) { http.ServeFile(rw, r, *wasmPath) })
	mux.HandleFunc("/wasm_exec.js", func(rw http.ResponseWriter, r *http.Request) { http.ServeFile(rw, r, *wasmExecPath) })
	mux.HandleFunc("/client-key", func(rw http.ResponseWriter, r *http.Request) { rw.Write(w.clientPEM) })
	srv := httptest.NewServer(mux)
	defer srv.Close()
	q := url.Values{"relay": {w.relay}, "privateKey": {w.clientPriv}, "address": {"10.9.0.2"}, "peerKey": {w.peerPub},
		"target": {w.sshAddr}, "user": {"herdr"}, "hostKey": {w.hostKey}, "bulkMiB": {strconv.Itoa(*bulkMiB)}}

	opts := append(chromedp.DefaultExecAllocatorOptions[:], chromedp.ExecPath(bin), chromedp.Flag("headless", "new"), chromedp.Flag("no-sandbox", true))
	alloc, cancelAlloc := chromedp.NewExecAllocator(t.Context(), opts...)
	defer cancelAlloc()
	browser, cancelBrowser := chromedp.NewContext(alloc)
	defer cancelBrowser()
	ctx, cancel := context.WithTimeout(browser, 120*time.Second)
	defer cancel()
	var done bool
	var res map[string]any
	var errStr string
	if err := chromedp.Run(ctx,
		chromedp.Navigate(srv.URL+"/page.html?"+q.Encode()),
		chromedp.Poll("window.spike && window.spike.done", &done, chromedp.WithPollingTimeout(110*time.Second)),
		chromedp.Evaluate("window.spike.result", &res),
		chromedp.Evaluate("window.spike.error || ''", &errStr),
	); err != nil {
		t.Fatal(err)
	}
	if errStr != "" {
		t.Fatal(errStr)
	}
	if res["output"] != "ran: hc connect" {
		t.Fatalf("got %v", res)
	}
	t.Logf("in Chromium: %v", res)
}
