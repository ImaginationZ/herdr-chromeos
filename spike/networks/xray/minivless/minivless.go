// Package minivless is a VLESS client of our own, without Xray-core: the
// protocol's request header (version 0, the user ID, no addons, a TCP
// command and the target) before the first bytes, and its response header
// (version, addons) before the first bytes back. Plain VLESS
// ("encryption": "none") carries no crypto of its own: the carrier gives it,
// TLS from Go's crypto/tls over a Direct Sockets connection, or a wss://
// WebSocket that the browser itself encrypts.
//
// No flow (XTLS Vision), no mux, no UDP, no REALITY: see
// docs/spike-networks.md.
package minivless

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"

	"github.com/coder/websocket"
)

// ParseUUID reads a user ID as Xray writes it (8-4-4-4-12 hex digits).
func ParseUUID(s string) ([16]byte, error) {
	var id [16]byte
	b, err := hex.DecodeString(strings.ReplaceAll(s, "-", ""))
	if err != nil || len(b) != 16 {
		return id, errors.New("minivless: not a UUID")
	}
	copy(id[:], b)
	return id, nil
}

// Header is the request header for a TCP stream to target (host:port).
func Header(id [16]byte, target string) ([]byte, error) {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return nil, err
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return nil, err
	}
	h := []byte{0} // version
	h = append(h, id[:]...)
	h = append(h, 0, 1) // no addons; command TCP
	h = binary.BigEndian.AppendUint16(h, uint16(p))
	if a, err := netip.ParseAddr(host); err == nil {
		if a.Is4() {
			h = append(h, 1)
			b := a.As4()
			h = append(h, b[:]...)
		} else {
			h = append(h, 3)
			b := a.As16()
			h = append(h, b[:]...)
		}
	} else {
		if len(host) > 255 {
			return nil, errors.New("minivless: host name too long")
		}
		h = append(h, 2, byte(len(host)))
		h = append(h, host...)
	}
	return h, nil
}

// Conn is a VLESS stream over a carrier conn.
type Conn struct {
	net.Conn
	once sync.Once
	err  error
}

// Client starts a VLESS stream to target over carrier: it writes the header
// now and reads the response header with the first Read.
func Client(carrier net.Conn, id [16]byte, target string) (*Conn, error) {
	h, err := Header(id, target)
	if err != nil {
		return nil, err
	}
	if _, err := carrier.Write(h); err != nil {
		return nil, err
	}
	return &Conn{Conn: carrier}, nil
}

func (c *Conn) Read(p []byte) (int, error) {
	c.once.Do(func() {
		var h [2]byte
		if _, err := io.ReadFull(c.Conn, h[:]); err != nil {
			c.err = fmt.Errorf("minivless: response: %w", err)
			return
		}
		if h[0] != 0 {
			c.err = fmt.Errorf("minivless: response version %d", h[0])
			return
		}
		_, c.err = io.CopyN(io.Discard, c.Conn, int64(h[1])) // addons
	})
	if c.err != nil {
		return 0, c.err
	}
	return c.Conn.Read(p)
}

// DialTLS is VLESS over TLS over a TCP conn the caller opened (Direct
// Sockets in the app): tc names the server and how to check its
// certificate.
func DialTLS(ctx context.Context, tcp net.Conn, tc *tls.Config, id [16]byte, target string) (*Conn, error) {
	t := tls.Client(tcp, tc)
	if err := t.HandshakeContext(ctx); err != nil {
		tcp.Close()
		return nil, err
	}
	return Client(t, id, target)
}

// DialWebSocket is VLESS over a WebSocket (ws:// or wss://). In js/wasm the
// websocket package uses the browser's WebSocket, so this works in the plain
// web app too, with no Direct Sockets.
func DialWebSocket(ctx context.Context, url string, id [16]byte, target string) (*Conn, error) {
	ws, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(-1)
	// The NetConn's context is the stream's lifetime, not the dial's.
	return Client(websocket.NetConn(context.Background(), ws, websocket.MessageBinary), id, target)
}
