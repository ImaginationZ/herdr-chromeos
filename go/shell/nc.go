package shell

import (
	"context"
	"io"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
)

// cmdNc is OpenBSD netcat's client as a ProxyCommand runs it: stdin to a
// connection and the connection to stdout, directly with the app's
// carrier, or through a proxy on the app's loopback in the one form the
// app writes (go/proxydial):
//
//	nc host port
//	nc -X 5|connect -x 127.0.0.1:PORT host port
//
// OpenSSH in the in-app Linux runs a Host's ProxyCommand this way through
// the nc helper.
func cmdNc(ctx context.Context, s *Shell, io_ *stdio, args []string) int {
	var proxy *proxydial.Proxy
	kind := ""
	var rest []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-X" && i+1 < len(args):
			i++
			kind = args[i]
		case a == "-x" && i+1 < len(args):
			i++
			host, port, err := net.SplitHostPort(args[i])
			n, perr := strconv.Atoi(port)
			if err != nil || perr != nil || (host != "127.0.0.1" && host != "localhost") {
				io_.errorf("nc: proxy %s: only 127.0.0.1:PORT, the app's loopback\n", args[i])
				return 1
			}
			proxy = &proxydial.Proxy{Kind: "socks5", Port: n}
		case strings.HasPrefix(a, "-"):
			io_.errorf("nc: option %s: this nc connects only: nc [-X 5|connect -x 127.0.0.1:PORT] host port\n", a)
			return 1
		default:
			rest = append(rest, a)
		}
	}
	if len(rest) != 2 {
		io_.errorf("usage: nc [-X 5|connect -x 127.0.0.1:PORT] host port\n")
		return 1
	}
	port, err := strconv.Atoi(rest[1])
	if err != nil || port < 1 || port > 65535 {
		io_.errorf("nc: port number invalid: %s\n", rest[1])
		return 1
	}
	if proxy != nil {
		switch kind {
		case "", "5":
		case "connect":
			proxy.Kind = "http"
		default:
			io_.errorf("nc: proxy protocol %s: only 5 and connect\n", kind)
			return 1
		}
	}
	var conn net.Conn
	if proxy == nil {
		conn, err = s.host.Dial(rest[0], port)
	} else {
		dctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		conn, err = proxydial.Dial(dctx, *proxy, rest[0], port)
		cancel()
	}
	if err != nil {
		io_.errorf("nc: connect to %s port %d (tcp) failed: %v\n", rest[0], port, err)
		return 1
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	defer conn.Close()
	go func() {
		io.Copy(conn, io_.in)
		// The end of stdin: as netcat with -N would, the connection's write side ends where it can.
		if cw, ok := conn.(interface{ CloseWrite() error }); ok {
			cw.CloseWrite()
		}
	}()
	io.Copy(io_.out, conn)
	return 0
}
