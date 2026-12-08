package proxydial

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// serve runs one proxy connection's handler on a loopback port.
func serve(t *testing.T, handle func(c net.Conn)) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); handle(c) }()
		}
	}()
	return l.Addr().(*net.TCPAddr).Port
}

func TestSOCKS5(t *testing.T) {
	Loopback = DialLoopback
	t.Cleanup(func() { Loopback = nil })
	var asked []byte
	port := serve(t, func(c net.Conn) {
		hello := make([]byte, 3)
		io.ReadFull(c, hello)
		c.Write([]byte{5, 0})
		head := make([]byte, 5)
		io.ReadFull(c, head)
		rest := make([]byte, int(head[4])+2)
		io.ReadFull(c, rest)
		asked = append(append(hello, head...), rest...)
		c.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0})
		c.Write([]byte("SSH-2.0-test\r\n"))
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := Dial(ctx, Proxy{Kind: "socks5", Port: port}, "devbox.example", 22)
	if err != nil {
		t.Fatal(err)
	}
	line, _ := bufio.NewReader(c).ReadString('\n')
	if line != "SSH-2.0-test\r\n" {
		t.Fatalf("after the answer: %q", line)
	}
	want := append([]byte{5, 1, 0, 5, 1, 0, 3, 14}, append([]byte("devbox.example"), 0, 22)...)
	if !bytes.Equal(asked, want) {
		t.Fatalf("asked % x, want % x", asked, want)
	}
}

func TestSOCKS5Refused(t *testing.T) {
	Loopback = DialLoopback
	t.Cleanup(func() { Loopback = nil })
	port := serve(t, func(c net.Conn) {
		io.ReadFull(c, make([]byte, 3))
		c.Write([]byte{5, 0})
		io.ReadFull(c, make([]byte, 10))
		c.Write([]byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
	})
	_, err := Dial(context.Background(), Proxy{Kind: "socks5", Port: port}, "10.0.0.1", 22)
	if err == nil || !strings.Contains(err.Error(), "10.0.0.1:22: connection refused") {
		t.Fatal(err)
	}
}

func TestConnect(t *testing.T) {
	Loopback = DialLoopback
	t.Cleanup(func() { Loopback = nil })
	var asked string
	port := serve(t, func(c net.Conn) {
		r := bufio.NewReader(c)
		for {
			l, _ := r.ReadString('\n')
			asked += l
			if l == "\r\n" || l == "" {
				break
			}
		}
		io.WriteString(c, "HTTP/1.1 200 Connection established\r\nProxy-Agent: x\r\n\r\nSSH-2.0-test\r\n")
	})
	c, err := Dial(context.Background(), Proxy{Kind: "http", Port: port}, "::1", 2222)
	if err != nil {
		t.Fatal(err)
	}
	line, _ := bufio.NewReader(c).ReadString('\n')
	if line != "SSH-2.0-test\r\n" || asked != "CONNECT [::1]:2222 HTTP/1.0\r\n\r\n" {
		t.Fatalf("asked %q, then got %q", asked, line)
	}
	port = serve(t, func(c net.Conn) { io.WriteString(c, "HTTP/1.1 403 Forbidden\r\n\r\n") })
	if _, err := Dial(context.Background(), Proxy{Kind: "http", Port: port}, "h", 22); err == nil || !strings.Contains(err.Error(), "h:22: 403 Forbidden") {
		t.Fatal(err)
	}
}

// A build without Xray has nothing on its loopback.
func TestNothingListens(t *testing.T) {
	_, err := Dial(context.Background(), Proxy{Kind: "socks5", Port: 1080}, "h", 22)
	if err == nil || err.Error() != "connect to 127.0.0.1:1080: nothing listens there in this app" {
		t.Fatal(err)
	}
}
