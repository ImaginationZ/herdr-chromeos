//go:build js && wasm

// Command wasm is the spike's page side for WireGuard: wgnode, wsdgram and
// go/sshlink in one Go WebAssembly. It sets one global:
//
//	herdrWG.sshExec({relay, privateKey, address, peerKey, target, user, key,
//	    hostKey, bulkMiB}) -> Promise<{output, bulkMBps, ...}>
//
// The datagrams go over relay, the stand-in for Direct Sockets UDP.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"runtime"
	"strings"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"herdr-chromeos/spike/networks/wireguard/wgnode"
	"herdr-chromeos/spike/networks/wireguard/wsdgram"
)

func main() {
	js.Global().Set("herdrWG", js.ValueOf(map[string]any{
		"sshExec": js.FuncOf(func(_ js.Value, a []js.Value) any { return promise(func() (any, error) { return sshExec(a[0]) }) }),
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
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	s, err := wsdgram.Dial(ctx, str(cfg, "relay"))
	if err != nil {
		return nil, err
	}
	addr, err := netip.ParseAddr(str(cfg, "address"))
	if err != nil {
		return nil, err
	}
	n, err := wgnode.Start(wgnode.Config{PrivateKey: str(cfg, "privateKey"), Address: addr, PeerKey: str(cfg, "peerKey"),
		AllowedIPs: []string{"10.9.0.0/24"}, KeepAlive: 25, Socket: s})
	if err != nil {
		return nil, err
	}
	defer n.Close()
	target := str(cfg, "target")
	conn, err := n.Dial(ctx, target)
	if err != nil {
		return nil, err
	}
	out["dialMs"] = ms() // includes the WireGuard handshake
	want := str(cfg, "hostKey")
	cl, err := sshlink.Open(ctx, conn, sshlink.Config{Address: target, User: str(cfg, "user"), PrivateKey: []byte(str(cfg, "key")),
		CheckHostKey: func(k sshlink.HostKey) error {
			if k.Fingerprint != want {
				return errors.New("unexpected host key")
			}
			return nil
		}})
	if err != nil {
		return nil, err
	}
	defer cl.Close()
	out["sshMs"] = ms()
	e, err := cl.Exec(ctx, "hc connect")
	if err != nil {
		return nil, err
	}
	b, _ := io.ReadAll(e)
	e.Wait()
	out["execMs"] = ms()
	out["output"] = strings.TrimSpace(string(b))
	if mib := str(cfg, "bulkMiB"); mib != "" {
		start := time.Now()
		e, err := cl.Exec(ctx, "bulk "+mib)
		if err != nil {
			return nil, err
		}
		got, _ := io.Copy(io.Discard, e)
		e.Wait()
		out["bulkMB"] = fmt.Sprintf("%.1f", float64(got)/1e6)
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
