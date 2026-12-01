//go:build js && wasm

package main

import (
	"errors"
	"io"
	"net"
	"sync"
	"syscall/js"
	"time"
)

// jsConn is the SSH transport as a net.Conn: JavaScript owns the socket
// (Chrome's TCPSocket, or Node's net.Socket in tests) and moves bytes with
// two callbacks. Reads block a goroutine, never the event loop.
type jsConn struct {
	write js.Value // function(Uint8Array)
	close js.Value // function()

	mu     sync.Mutex
	buf    []byte
	wake   chan struct{} // capacity 1: a send never blocks
	eof    error
	closed bool
}

func newJSConn(write, close js.Value) *jsConn {
	return &jsConn{write: write, close: close, wake: make(chan struct{}, 1)}
}

// push is called from JavaScript with bytes that arrived.
func (c *jsConn) push(b []byte) {
	c.mu.Lock()
	c.buf = append(c.buf, b...)
	c.mu.Unlock()
	c.signal()
}

// ended is called from JavaScript when the socket ended.
func (c *jsConn) ended(reason string) {
	c.mu.Lock()
	if c.eof == nil {
		if reason == "" {
			c.eof = io.EOF
		} else {
			c.eof = errors.New(reason)
		}
	}
	c.mu.Unlock()
	c.signal()
}

func (c *jsConn) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *jsConn) Read(p []byte) (int, error) {
	for {
		c.mu.Lock()
		if len(c.buf) > 0 {
			n := copy(p, c.buf)
			c.buf = c.buf[n:]
			if len(c.buf) == 0 {
				c.buf = nil
			}
			c.mu.Unlock()
			return n, nil
		}
		if c.eof != nil || c.closed {
			err := c.eof
			if err == nil {
				err = net.ErrClosed
			}
			c.mu.Unlock()
			return 0, err
		}
		c.mu.Unlock()
		<-c.wake
	}
}

func (c *jsConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	dead := c.closed || c.eof != nil
	c.mu.Unlock()
	if dead {
		return 0, net.ErrClosed
	}
	u := js.Global().Get("Uint8Array").New(len(p))
	js.CopyBytesToJS(u, p)
	c.write.Invoke(u)
	return len(p), nil
}

func (c *jsConn) Close() error {
	c.mu.Lock()
	was := c.closed
	c.closed = true
	c.mu.Unlock()
	if !was {
		c.close.Invoke()
	}
	c.signal()
	return nil
}

type jsAddr struct{}

func (jsAddr) Network() string { return "tcp" }
func (jsAddr) String() string  { return "direct-socket" }

func (c *jsConn) LocalAddr() net.Addr              { return jsAddr{} }
func (c *jsConn) RemoteAddr() net.Addr             { return jsAddr{} }
func (c *jsConn) SetDeadline(time.Time) error      { return nil }
func (c *jsConn) SetReadDeadline(time.Time) error  { return nil }
func (c *jsConn) SetWriteDeadline(time.Time) error { return nil }
