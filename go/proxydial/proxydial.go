// Package proxydial is the one ProxyCommand the app's SSH takes, as a
// laptop's ssh runs it with OpenBSD netcat:
//
//	ProxyCommand nc -X 5 -x 127.0.0.1:PORT %h %p        (SOCKS5)
//	ProxyCommand nc -X connect -x 127.0.0.1:PORT %h %p  (HTTP CONNECT)
//
// app/ssh-config.ts reads that line; this does what nc would, without a
// program: it connects to 127.0.0.1:PORT and asks the proxy there for
// host:port. In the app's WebAssembly, 127.0.0.1 is Go's in-process
// network, where the app's Xray listens (go/xray), so the connection never
// leaves the page; natively, it is the real loopback.
package proxydial

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

// Proxy is the proxy a ProxyCommand names.
type Proxy struct {
	// Kind is "socks5" (nc -X 5) or "http" (nc -X connect).
	Kind string `json:"kind"`
	Port int    `json:"port"`
}

// Loopback connects to 127.0.0.1:port. It is nil in a build where nothing
// can listen there, one without Xray, so that build links no network code
// of Go's (about 0.3 MB of wasm); go/xray sets it to DialLoopback.
var Loopback func(port int) (net.Conn, error)

// DialLoopback is a TCP connection to 127.0.0.1:port: an address, not a
// name, so no resolver is linked.
func DialLoopback(port int) (net.Conn, error) {
	return net.DialTCP("tcp", nil, &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
}

// Address is where the proxy listens.
func (p Proxy) Address() string { return net.JoinHostPort("127.0.0.1", strconv.Itoa(p.Port)) }

// Dial connects to host:port through the proxy.
func Dial(ctx context.Context, p Proxy, host string, port int) (net.Conn, error) {
	if p.Kind != "socks5" && p.Kind != "http" {
		return nil, fmt.Errorf("proxy kind %q: only socks5 and http", p.Kind)
	}
	if p.Port < 1 || p.Port > 65535 || port < 1 || port > 65535 {
		return nil, errors.New("bad port")
	}
	if Loopback == nil {
		return nil, fmt.Errorf("connect to %s: nothing listens there in this app", p.Address())
	}
	c, err := Loopback(p.Port)
	if err != nil {
		return nil, fmt.Errorf("%s proxy at %s: %w", p.Kind, p.Address(), err)
	}
	if dl, ok := ctx.Deadline(); ok {
		c.SetDeadline(dl)
	} else {
		c.SetDeadline(time.Now().Add(20 * time.Second))
	}
	if p.Kind == "socks5" {
		err = socks5(c, host, port)
	} else {
		err = connect(c, host, port)
	}
	if err != nil {
		c.Close()
		return nil, fmt.Errorf("%s proxy at %s: %w", p.Kind, p.Address(), err)
	}
	c.SetDeadline(time.Time{})
	return c, nil
}

// socks5 is RFC 1928 with no authentication, as nc -X 5 asks: the host by
// name, or as an address when it is one.
func socks5(c net.Conn, host string, port int) error {
	if _, err := c.Write([]byte{5, 1, 0}); err != nil {
		return err
	}
	var hello [2]byte
	if _, err := readFull(c, hello[:]); err != nil {
		return err
	}
	if hello[0] != 5 || hello[1] != 0 {
		return errors.New("it asks for a login (nc offers none)")
	}
	req := []byte{5, 1, 0}
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Is4() {
			req = append(append(req, 1), ip.AsSlice()...)
		} else {
			req = append(append(req, 4), ip.AsSlice()...)
		}
	} else {
		if len(host) > 255 {
			return errors.New("host name too long")
		}
		req = append(append(req, 3, byte(len(host))), host...)
	}
	req = binary.BigEndian.AppendUint16(req, uint16(port))
	if _, err := c.Write(req); err != nil {
		return err
	}
	var head [4]byte
	if _, err := readFull(c, head[:]); err != nil {
		return err
	}
	if head[0] != 5 {
		return errors.New("not a SOCKS5 answer")
	}
	if head[1] != 0 {
		return fmt.Errorf("%s:%d: %s", host, port, socksReply(head[1]))
	}
	n := 0
	switch head[3] {
	case 1:
		n = 4
	case 4:
		n = 16
	case 3:
		var l [1]byte
		if _, err := readFull(c, l[:]); err != nil {
			return err
		}
		n = int(l[0])
	default:
		return errors.New("a bad SOCKS5 answer")
	}
	rest := make([]byte, n+2)
	_, err := readFull(c, rest)
	return err
}

func socksReply(code byte) string {
	switch code {
	case 1:
		return "general SOCKS server failure"
	case 2:
		return "connection not allowed by ruleset"
	case 3:
		return "network unreachable"
	case 4:
		return "host unreachable"
	case 5:
		return "connection refused"
	case 6:
		return "TTL expired"
	case 7:
		return "command not supported"
	case 8:
		return "address type not supported"
	}
	return fmt.Sprintf("SOCKS5 error %d", code)
}

// connect is an HTTP CONNECT, as nc -X connect sends it.
func connect(c net.Conn, host string, port int) error {
	target := net.JoinHostPort(host, strconv.Itoa(port))
	if _, err := fmt.Fprintf(c, "CONNECT %s HTTP/1.0\r\n\r\n", target); err != nil {
		return err
	}
	// Byte by byte, so nothing after the answer's head is read.
	r := bufio.NewReaderSize(oneByte{c}, 16)
	status, err := r.ReadString('\n')
	if err != nil {
		return err
	}
	f := strings.Fields(status)
	if len(f) < 2 || !strings.HasPrefix(f[0], "HTTP/") {
		return errors.New("not an HTTP answer")
	}
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return err
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}
	if f[1] != "200" {
		return fmt.Errorf("%s: %s", target, strings.TrimSpace(strings.Join(f[1:], " ")))
	}
	return nil
}

// oneByte reads one byte at a time.
type oneByte struct{ c net.Conn }

func (o oneByte) Read(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return o.c.Read(p)
}

func readFull(c net.Conn, b []byte) (int, error) {
	n := 0
	for n < len(b) {
		m, err := c.Read(b[n:])
		n += m
		if err != nil {
			return n, err
		}
	}
	return n, nil
}
