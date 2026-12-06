// Package wsdgram carries datagrams over a WebSocket, one binary message
// each: the spike's stand-in for Direct Sockets' UDPSocket, which only an
// installed IWA has. Dial works natively and in js/wasm (the browser's
// WebSocket); Relay is the other end, a test server's bridge to a UDP port.
package wsdgram

import (
	"context"
	"net"
	"net/http"

	"github.com/coder/websocket"
)

// Conn is one datagram socket over a WebSocket.
type Conn struct{ ws *websocket.Conn }

// Dial opens the WebSocket.
func Dial(ctx context.Context, url string) (*Conn, error) {
	ws, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		return nil, err
	}
	return &Conn{ws}, nil
}

// ReadPacket reads the next datagram into p.
func (c *Conn) ReadPacket(p []byte) (int, error) {
	_, b, err := c.ws.Read(context.Background())
	if err != nil {
		return 0, err
	}
	return copy(p, b), nil
}

// WritePacket sends one datagram.
func (c *Conn) WritePacket(p []byte) error {
	return c.ws.Write(context.Background(), websocket.MessageBinary, p)
}

// Close closes the WebSocket.
func (c *Conn) Close() error { return c.ws.Close(websocket.StatusNormalClosure, "") }

// Relay bridges each WebSocket to a UDP socket connected to target.
func Relay(target string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		udp, err := net.Dial("udp", target)
		if err != nil {
			ws.Close(websocket.StatusInternalError, err.Error())
			return
		}
		defer udp.Close()
		ctx := r.Context()
		go func() {
			b := make([]byte, 65535)
			for {
				n, err := udp.Read(b)
				if err != nil {
					return
				}
				if ws.Write(ctx, websocket.MessageBinary, b[:n]) != nil {
					return
				}
			}
		}()
		for {
			_, b, err := ws.Read(ctx)
			if err != nil {
				return
			}
			udp.Write(b)
		}
	})
}
