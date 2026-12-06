//go:build js && wasm

// Command wasm is the spike's page side: tsnode and go/sshlink in one Go
// WebAssembly, as the app would carry them. It sets one global:
//
//	herdrTailnet.sshExec({controlURL, authKey, hostname, target, user,
//	    key, hostKey, command, storage}) -> Promise<{output, ...}>
//
// storage is {getState(key) -> hex string, setState(key, hex)}, as
// cmd/tsconnect's stateStorage: the page keeps the node's state, here in
// localStorage, in the app in its own storage beside the device key.
package main

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"runtime"
	"strings"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"herdr-chromeos/spike/networks/tailscale/tsnode"
	"tailscale.com/ipn"
)

func main() {
	js.Global().Set("herdrTailnet", js.ValueOf(map[string]any{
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
	node, err := tsnode.Start(tsnode.Config{
		ControlURL: str(cfg, "controlURL"),
		AuthKey:    str(cfg, "authKey"),
		Hostname:   str(cfg, "hostname"),
		Store:      jsStore{cfg.Get("storage")},
		Logf:       log.Printf,
	})
	if err != nil {
		return nil, err
	}
	defer node.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := node.WaitRunning(ctx, 5*time.Second); err != nil {
		out["state"] = node.State().String()
		if errors.Is(err, tsnode.ErrNeedsLogin) {
			out["needsLogin"] = true
			return out, nil
		}
		return nil, err
	}
	out["runningMs"] = ms()
	if a := node.Addresses(); len(a) > 0 {
		out["self"] = a[0].Addr().String()
	}
	conn, err := node.Dial(ctx, str(cfg, "target"))
	if err != nil {
		return nil, err
	}
	out["dialMs"] = ms()
	want := str(cfg, "hostKey")
	client, err := sshlink.Open(ctx, conn, sshlink.Config{
		Address:    str(cfg, "target"),
		User:       str(cfg, "user"),
		PrivateKey: []byte(str(cfg, "key")),
		CheckHostKey: func(k sshlink.HostKey) error {
			if k.Fingerprint != want {
				return errors.New("unexpected host key " + k.Fingerprint)
			}
			return nil
		},
	})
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
	// holdSeconds keeps the node and the SSH connection up, idle, for the
	// test to read the page's CPU time (window.spikeHolding while it lasts).
	if s := str(cfg, "holdSeconds"); s != "" {
		d, _ := time.ParseDuration(s + "s")
		js.Global().Set("spikeHolding", true)
		time.Sleep(d)
		js.Global().Set("spikeHolding", false)
	}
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
	out["sysMB"] = float64(m.Sys) / (1 << 20)
	out["goroutines"] = runtime.NumGoroutine()
	return out, nil
}

// jsStore is ipn.StateStore over the page's storage, as cmd/tsconnect's
// jsStateStore: values are hex strings.
type jsStore struct{ v js.Value }

func (s jsStore) ReadState(id ipn.StateKey) ([]byte, error) {
	r := s.v.Call("getState", string(id))
	if r.Type() != js.TypeString || r.String() == "" {
		return nil, ipn.ErrStateNotExist
	}
	return hex.DecodeString(r.String())
}

func (s jsStore) WriteState(id ipn.StateKey, b []byte) error {
	s.v.Call("setState", string(id), hex.EncodeToString(b))
	return nil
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
