// Package xraytest is an Xray server on loopback for the app's tests, from
// the same Xray-core the app builds (go/xray): VLESS over TCP with TLS (a
// self-signed certificate, which clients pin), with REALITY (borrowing the
// handshake of a TLS 1.3 site of its own), and with REALITY and the
// xtls-rprx-vision flow, each with a freedom outbound, so a client reaches
// any loopback port through it. Its user ID and keys are made at each start.
// Never in the app's wasm (scripts/upstream-check.mjs).
package xraytest

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/xtls/xray-core/core"
	"github.com/xtls/xray-core/infra/conf/serial"

	_ "github.com/xtls/xray-core/main/distro/all"
)

// Server is the running server and what a client needs to reach it.
type Server struct {
	UUID        string `json:"uuid"`
	TLSPort     int    `json:"tlsPort"`
	CertSHA256  string `json:"certSha256"`
	RealityPort int    `json:"realityPort"`
	VisionPort  int    `json:"visionPort"`
	PublicKey   string `json:"publicKey"`
	ShortID     string `json:"shortId"`

	x    *core.Instance
	site *httptest.Server
}

// The names clients ask for, as the server's certificate and REALITY have them.
const (
	TLSName     = "vless.test"
	RealityName = "reality.test"
)

func freePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func pemLines(typ string, der []byte) []string {
	return strings.Split(strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: der}))), "\n")
}

func uuid() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// Start starts a server.
func Start() (*Server, error) {
	s := &Server{UUID: uuid()}
	var err error
	for _, p := range []*int{&s.TLSPort, &s.RealityPort, &s.VisionPort} {
		if *p, err = freePort(); err != nil {
			return nil, err
		}
	}
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: TLSName}, DNSNames: []string{TLSName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(der)
	s.CertSHA256 = hex.EncodeToString(sum[:])
	keyDER, _ := x509.MarshalPKCS8PrivateKey(key)

	rk, _ := ecdh.X25519().GenerateKey(rand.Reader)
	s.PublicKey = base64.RawURLEncoding.EncodeToString(rk.PublicKey().Bytes())
	var sid [4]byte
	rand.Read(sid[:])
	s.ShortID = hex.EncodeToString(sid[:])
	s.site = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "a site") }))
	s.site.EnableHTTP2 = true
	s.site.StartTLS()

	reality := map[string]any{"target": strings.TrimPrefix(s.site.URL, "https://"), "serverNames": []string{RealityName},
		"privateKey": base64.RawURLEncoding.EncodeToString(rk.Bytes()), "shortIds": []string{s.ShortID}}
	inbound := func(port int, flow string, stream map[string]any) map[string]any {
		return map[string]any{"listen": "127.0.0.1", "port": port, "protocol": "vless",
			"settings":       map[string]any{"clients": []map[string]any{{"id": s.UUID, "flow": flow}}, "decryption": "none"},
			"streamSettings": stream}
	}
	config := map[string]any{
		"log": map[string]any{"loglevel": "warning"},
		"inbounds": []any{
			inbound(s.TLSPort, "", map[string]any{"network": "tcp", "security": "tls", "tlsSettings": map[string]any{
				"certificates": []any{map[string]any{"certificate": pemLines("CERTIFICATE", der), "key": pemLines("PRIVATE KEY", keyDER)}}}}),
			inbound(s.RealityPort, "", map[string]any{"network": "tcp", "security": "reality", "realitySettings": reality}),
			inbound(s.VisionPort, "xtls-rprx-vision", map[string]any{"network": "tcp", "security": "reality", "realitySettings": reality}),
		},
		// Freedom blocks private addresses by default; the tests' targets are on loopback.
		"outbounds": []any{map[string]any{"protocol": "freedom", "settings": map[string]any{"finalRules": []any{map[string]any{"action": "allow", "ip": []string{"127.0.0.0/8", "::1/128"}}}}}},
	}
	b, _ := json.Marshal(config)
	c, err := serial.LoadJSONConfig(bytes.NewReader(b))
	if err != nil {
		s.site.Close()
		return nil, err
	}
	if s.x, err = core.New(c); err == nil {
		err = s.x.Start()
	}
	if err != nil {
		s.site.Close()
		return nil, err
	}
	return s, nil
}

// Close stops the server.
func (s *Server) Close() {
	s.x.Close()
	s.site.Close()
}

// Outbound is a client's VLESS outbound to the server: "tls" (the
// certificate pinned), "reality", or "vision" (REALITY with the
// xtls-rprx-vision flow), each with uTLS's Chrome hello.
func (s *Server) Outbound(kind string) map[string]any {
	port, flow := s.TLSPort, ""
	stream := map[string]any{"network": "tcp", "security": "tls",
		"tlsSettings": map[string]any{"serverName": TLSName, "pinnedPeerCertSha256": s.CertSHA256, "fingerprint": "chrome"}}
	switch kind {
	case "tls":
	case "reality", "vision":
		port = s.RealityPort
		if kind == "vision" {
			port, flow = s.VisionPort, "xtls-rprx-vision"
		}
		stream = map[string]any{"network": "tcp", "security": "reality",
			"realitySettings": map[string]any{"serverName": RealityName, "fingerprint": "chrome", "publicKey": s.PublicKey, "shortId": s.ShortID}}
	default:
		panic(fmt.Sprintf("xraytest: no outbound %q", kind))
	}
	return map[string]any{"tag": "proxy", "protocol": "vless",
		"settings": map[string]any{"vnext": []any{map[string]any{"address": "127.0.0.1", "port": port,
			"users": []any{map[string]any{"id": s.UUID, "encryption": "none", "flow": flow}}}}},
		"streamSettings": stream}
}

// ClientConfig is a client's config.json, as a laptop's Xray client would
// have it: a SOCKS inbound on socksPort, an HTTP one on httpPort (0: none),
// the outbound of kind, and a routing rule that sends everything to it.
func (s *Server) ClientConfig(kind string, socksPort, httpPort int) []byte {
	inbounds := []any{map[string]any{"tag": "socks", "listen": "127.0.0.1", "port": socksPort, "protocol": "socks", "settings": map[string]any{"udp": false}}}
	if httpPort != 0 {
		inbounds = append(inbounds, map[string]any{"tag": "http", "listen": "127.0.0.1", "port": httpPort, "protocol": "http"})
	}
	b, _ := json.MarshalIndent(map[string]any{
		"log":       map[string]any{"loglevel": "info"},
		"inbounds":  inbounds,
		"outbounds": []any{s.Outbound(kind), map[string]any{"tag": "direct", "protocol": "freedom"}},
		"routing":   map[string]any{"domainStrategy": "AsIs", "rules": []any{map[string]any{"type": "field", "network": "tcp,udp", "outboundTag": "proxy"}}},
	}, "", "  ")
	return b
}
