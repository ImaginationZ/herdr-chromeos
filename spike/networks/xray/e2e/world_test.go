package e2e

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"github.com/coder/websocket"
	"github.com/xtls/xray-core/core"
	"github.com/xtls/xray-core/infra/conf/serial"
	"golang.org/x/crypto/ssh"
	"google.golang.org/protobuf/proto"

	_ "github.com/xtls/xray-core/main/distro/all" // the server side: every feature
)

// world is an Xray server on loopback with three VLESS inbounds (TCP+TLS,
// WebSocket, TCP+REALITY), a freedom outbound, and an SSH server behind it.
type world struct {
	uuid                string
	tlsPort, wsPort     int
	realityPort         int
	visionPort          int    // REALITY with the xtls-rprx-vision flow, as most REALITY servers run
	certSHA256          string // the TLS inbound's certificate, for pinning
	realityPub, shortID string
	sshAddr, hostKey    string
	clientPEM           []byte
	relay               string // ws:// URL of a WebSocket-to-TCP relay, as the app's tests stand in for Direct Sockets
}

func freePort(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func pemLines(typ string, der []byte) []string {
	return strings.Split(strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: der}))), "\n")
}

func newWorld(t *testing.T) *world {
	w := &world{uuid: "6f1c6a8e-3b7e-4f0a-9d2c-4e5b6a7c8d9e", tlsPort: freePort(t), wsPort: freePort(t), realityPort: freePort(t), visionPort: freePort(t)}

	// TLS inbound's certificate: self-signed, pinned by the client.
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "vless.test"}, DNSNames: []string{"vless.test"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(der)
	w.certSHA256 = hex.EncodeToString(sum[:])
	keyDER, _ := x509.MarshalPKCS8PrivateKey(key)

	// REALITY: an X25519 key pair, and a TLS 1.3 site it borrows handshakes from.
	rk, _ := ecdh.X25519().GenerateKey(rand.Reader)
	w.realityPub = base64.RawURLEncoding.EncodeToString(rk.PublicKey().Bytes())
	w.shortID = "0123abcd"
	site := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "a site") }))
	site.EnableHTTP2 = true
	site.StartTLS()
	t.Cleanup(site.Close)

	clients := []map[string]any{{"id": w.uuid}}
	inb := func(port int, stream map[string]any) map[string]any {
		return map[string]any{"listen": "127.0.0.1", "port": port, "protocol": "vless",
			"settings": map[string]any{"clients": clients, "decryption": "none"}, "streamSettings": stream}
	}
	realitySettings := map[string]any{
		"target": strings.TrimPrefix(site.URL, "https://"), "serverNames": []string{"reality.test"},
		"privateKey": base64.RawURLEncoding.EncodeToString(rk.Bytes()), "shortIds": []string{w.shortID}}
	vision := map[string]any{"listen": "127.0.0.1", "port": w.visionPort, "protocol": "vless",
		"settings":       map[string]any{"clients": []map[string]any{{"id": w.uuid, "flow": "xtls-rprx-vision"}}, "decryption": "none"},
		"streamSettings": map[string]any{"network": "tcp", "security": "reality", "realitySettings": realitySettings}}
	server := map[string]any{
		"log": map[string]any{"loglevel": "warning"},
		"inbounds": []any{
			inb(w.tlsPort, map[string]any{"network": "tcp", "security": "tls", "tlsSettings": map[string]any{
				"certificates": []any{map[string]any{"certificate": pemLines("CERTIFICATE", der), "key": pemLines("PRIVATE KEY", keyDER)}}}}),
			inb(w.wsPort, map[string]any{"network": "ws", "wsSettings": map[string]any{"path": "/vl"}}),
			inb(w.realityPort, map[string]any{"network": "tcp", "security": "reality", "realitySettings": realitySettings}),
			vision,
		},
		"outbounds": []any{map[string]any{"protocol": "freedom"}},
	}
	x, err := core.New(mustBuild(t, server))
	if err != nil {
		t.Fatal(err)
	}
	if err := x.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { x.Close() })

	// The SSH server behind it.
	_, cpriv, _ := ed25519.GenerateKey(rand.Reader)
	block, _ := ssh.MarshalPrivateKey(cpriv, "")
	w.clientPEM = pem.EncodeToMemory(block)
	csigner, _ := ssh.NewSignerFromKey(cpriv)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	w.sshAddr = ln.Addr().String()
	w.hostKey = serveSSH(ln, csigner.PublicKey())

	// A WebSocket-to-TCP relay: ws://…/?to=host:port. The page has no Direct
	// Sockets outside an installed IWA; this carries the same bytes.
	relay := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(rw, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		ws.SetReadLimit(-1)
		tcp, err := net.Dial("tcp", r.URL.Query().Get("to"))
		if err != nil {
			ws.Close(websocket.StatusBadGateway, err.Error())
			return
		}
		c := websocket.NetConn(context.Background(), ws, websocket.MessageBinary)
		go func() { io.Copy(tcp, c); tcp.Close() }()
		io.Copy(c, tcp)
		c.Close()
	}))
	t.Cleanup(relay.Close)
	w.relay = "ws" + strings.TrimPrefix(relay.URL, "http")
	return w
}

func mustBuild(t *testing.T, v any) *core.Config {
	b, _ := json.Marshal(v)
	c, err := serial.LoadJSONConfig(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("config: %v\n%s", err, b)
	}
	return c
}

// clientConfig is a client's core.Config in protobuf, for xclient.New: one
// VLESS outbound with the given stream settings.
func (w *world) clientConfig(t *testing.T, port int, stream map[string]any) []byte {
	return w.clientConfigFlow(t, port, "", stream)
}

func (w *world) clientConfigFlow(t *testing.T, port int, flow string, stream map[string]any) []byte {
	cfg := map[string]any{
		"log": map[string]any{"loglevel": "warning"},
		"outbounds": []any{map[string]any{"protocol": "vless",
			"settings": map[string]any{"vnext": []any{map[string]any{"address": "127.0.0.1", "port": port,
				"users": []any{map[string]any{"id": w.uuid, "encryption": "none", "flow": flow}}}}},
			"streamSettings": stream}},
	}
	b, err := proto.Marshal(mustBuild(t, cfg))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// clients are the client configs the tests try, by name.
func (w *world) clients(t *testing.T) map[string][]byte {
	return map[string][]byte{
		"tls": w.clientConfig(t, w.tlsPort, map[string]any{"network": "tcp", "security": "tls",
			"tlsSettings": map[string]any{"serverName": "vless.test", "pinnedPeerCertSha256": w.certSHA256}}),
		"tls+utls": w.clientConfig(t, w.tlsPort, map[string]any{"network": "tcp", "security": "tls",
			"tlsSettings": map[string]any{"serverName": "vless.test", "pinnedPeerCertSha256": w.certSHA256, "fingerprint": "chrome"}}),
		"ws": w.clientConfig(t, w.wsPort, map[string]any{"network": "ws", "wsSettings": map[string]any{"path": "/vl"}}),
		"reality": w.clientConfig(t, w.realityPort, map[string]any{"network": "tcp", "security": "reality",
			"realitySettings": map[string]any{"serverName": "reality.test", "fingerprint": "chrome", "publicKey": w.realityPub, "shortId": w.shortID}}),
		"reality+vision": w.clientConfigFlow(t, w.visionPort, "xtls-rprx-vision", map[string]any{"network": "tcp", "security": "reality",
			"realitySettings": map[string]any{"serverName": "reality.test", "fingerprint": "chrome", "publicKey": w.realityPub, "shortId": w.shortID}}),
	}
}

// serveSSH answers each exec with "ran: <command>" and status 0, for one
// client key; it returns the host key's fingerprint.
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

// sshExec runs one command over conn with go/sshlink, as the app would.
func (w *world) sshExec(ctx context.Context, conn net.Conn) (string, error) {
	c, err := sshlink.Open(ctx, conn, sshlink.Config{Address: w.sshAddr, User: "herdr", PrivateKey: w.clientPEM,
		CheckHostKey: func(k sshlink.HostKey) error {
			if k.Fingerprint != w.hostKey {
				return errors.New("wrong host key")
			}
			return nil
		}})
	if err != nil {
		return "", err
	}
	defer c.Close()
	e, err := c.Exec(ctx, "hc connect")
	if err != nil {
		return "", err
	}
	b, _ := io.ReadAll(e)
	return string(b), e.Wait()
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

var _ = tls.VersionTLS13
