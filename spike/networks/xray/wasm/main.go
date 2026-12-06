//go:build js && wasm

// Command wasm is the spike's page side for Xray: xclient (Xray-core),
// minivless and go/sshlink in one Go WebAssembly. It sets one global:
//
//	herdrXray.sshExec({mode, config, relay, wsURL, server, uuid, pin,
//	    serverName, target, user, key, hostKey}) -> Promise<{output, ...}>
//
// mode is "xray" (config: a protobuf core.Config, base64), "mini-tls" or
// "mini-ws". TCP goes through relay (ws://…/?to=host:port), which stands in
// for Direct Sockets as the app's own tests do; in the IWA, Xray's system
// dialer would be the Direct Sockets carrier instead.
package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"runtime"
	"strings"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"github.com/coder/websocket"
	xnet "github.com/xtls/xray-core/common/net"
	"github.com/xtls/xray-core/transport/internet"
	"herdr-chromeos/spike/networks/xray/bench"
	"herdr-chromeos/spike/networks/xray/minivless"
	"herdr-chromeos/spike/networks/xray/xclient"
)

var relay string

// relayDialer is Xray's system dialer over the relay: every TCP connection
// Xray opens (to the VLESS server) goes there.
type relayDialer struct{}

func (relayDialer) Dial(ctx context.Context, _ xnet.Address, dst xnet.Destination, _ *internet.SocketConfig) (net.Conn, error) {
	if dst.Network != xnet.Network_TCP {
		return nil, errors.New("only TCP")
	}
	return dialTCP(ctx, dst.NetAddr())
}

func (relayDialer) DestIpAddress() net.IP { return nil }

func dialTCP(ctx context.Context, address string) (net.Conn, error) {
	ws, _, err := websocket.Dial(ctx, relay+"?to="+url.QueryEscape(address), nil)
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(-1)
	return websocket.NetConn(context.Background(), ws, websocket.MessageBinary), nil
}

func main() {
	internet.UseAlternativeSystemDialer(relayDialer{})
	js.Global().Set("herdrXray", js.ValueOf(map[string]any{
		"sshExec": js.FuncOf(func(_ js.Value, a []js.Value) any { return promise(func() (any, error) { return sshExec(a[0]) }) }),
		"bench":   js.FuncOf(func(js.Value, []js.Value) any { return promise(func() (any, error) { return bench.Run(), nil }) }),
	}))
	select {}
}

func str(v js.Value, k string) string {
	if x := v.Get(k); x.Type() == js.TypeString {
		return x.String()
	}
	return ""
}

func sshExec(cfg js.Value) (any, error) {
	t0 := time.Now()
	ms := func() float64 { return float64(time.Since(t0).Microseconds()) / 1000 }
	out := map[string]any{}
	relay = str(cfg, "relay")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	id, err := minivless.ParseUUID(str(cfg, "uuid"))
	if err != nil {
		return nil, err
	}
	target := str(cfg, "target")
	var conn net.Conn
	switch str(cfg, "mode") {
	case "xray":
		b, err := base64.StdEncoding.DecodeString(str(cfg, "config"))
		if err != nil {
			return nil, err
		}
		c, err := xclient.New(b)
		if err != nil {
			return nil, err
		}
		defer c.Close()
		out["startMs"] = ms()
		conn, err = c.Dial(ctx, target)
		if err != nil {
			return nil, err
		}
	case "mini-tls":
		tcp, err := dialTCP(ctx, str(cfg, "server"))
		if err != nil {
			return nil, err
		}
		pin := str(cfg, "pin")
		conn, err = minivless.DialTLS(ctx, tcp, &tls.Config{ServerName: str(cfg, "serverName"), InsecureSkipVerify: true, MinVersion: tls.VersionTLS13,
			VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
				s := sha256.Sum256(raw[0])
				if hex.EncodeToString(s[:]) != pin {
					return errors.New("certificate not the pinned one")
				}
				return nil
			}}, id, target)
		if err != nil {
			return nil, err
		}
	case "mini-ws":
		conn, err = minivless.DialWebSocket(ctx, str(cfg, "wsURL"), id, target)
		if err != nil {
			return nil, err
		}
	default:
		return nil, errors.New("unknown mode")
	}
	out["dialMs"] = ms()
	want := str(cfg, "hostKey")
	client, err := sshlink.Open(ctx, conn, sshlink.Config{Address: target, User: str(cfg, "user"), PrivateKey: []byte(str(cfg, "key")),
		CheckHostKey: func(k sshlink.HostKey) error {
			if k.Fingerprint != want {
				return errors.New("unexpected host key")
			}
			return nil
		}})
	if err != nil {
		return nil, err
	}
	defer client.Close()
	out["sshMs"] = ms()
	e, err := client.Exec(ctx, str(cfg, "command"))
	if err != nil {
		return nil, err
	}
	b, err := io.ReadAll(e)
	if err != nil {
		return nil, err
	}
	e.Wait()
	out["execMs"] = ms()
	out["output"] = strings.TrimSpace(string(b))
	if mib := str(cfg, "bulkMiB"); mib != "" {
		start := time.Now()
		e, err := client.Exec(ctx, "bulk "+mib)
		if err != nil {
			return nil, err
		}
		got, _ := io.Copy(io.Discard, e)
		e.Wait()
		out["bulkMBps"] = fmt.Sprintf("%.1f", float64(got)/time.Since(start).Seconds()/1e6)
	}
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	out["heapMB"] = float64(m.HeapAlloc) / (1 << 20)
	return out, nil
}

func promise(f func() (any, error)) js.Value {
	var h js.Func
	h = js.FuncOf(func(_ js.Value, a []js.Value) any {
		resolve, reject := a[0], a[1]
		go func() {
			defer h.Release()
			v, err := f()
			if err != nil {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
				return
			}
			resolve.Invoke(v)
		}()
		return nil
	})
	return js.Global().Get("Promise").New(h)
}
