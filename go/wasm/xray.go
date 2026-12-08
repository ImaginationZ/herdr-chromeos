//go:build js && wasm && herdr_xray

package main

// herdrSsh.xray is the app's Xray (go/xray), as a service. The page starts
// it once, with what `xray up` kept, and Xray starts again from that config:
//
//	herdrSsh.xray.start({
//	  kept: { config: "/home/herdr-chromeos/.config/xray/config.json" } | null, // from IndexedDB
//	  save(stateOrNull) {...},                 // each up and down, to keep
//	  readFile(path) { return Promise<string | null> },   // the app's home
//	  dial(host, port) { return Promise<TcpCarrier> },   // Xray's outbound TCP: Direct Sockets
//	  listen(port, accept) { return Promise<{ close() }> }, // a TCPServerSocket on 127.0.0.1:port;
//	                                           // accept(carrier) for each connection it takes
//	  log(line) {...},                         // optional: Xray's log lines
//	});
//
// This computer's shell runs it as `xray`.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"syscall/js"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
	"github.com/ImaginationZ/herdr-chromeos/go/xray"
)

var (
	xrayMu      sync.Mutex
	xrayService *xray.Service
	xraySave    js.Value
	xrayKept    string // the config `xray up` kept, "" for none
)

func xrayObject() js.Value {
	return js.ValueOf(map[string]any{"start": js.FuncOf(xrayStart)})
}

func xrayStart(_ js.Value, args []js.Value) any {
	o := arg(args)
	dial, listen, logFn, readFile := o.Get("dial"), o.Get("listen"), o.Get("log"), o.Get("readFile")
	opts := xray.Options{
		Dial: func(ctx context.Context, host string, port int) (net.Conn, error) {
			carrier, err := await(dial.Invoke(host, port))
			if err != nil {
				return nil, err
			}
			return connOf(carrier), nil
		},
	}
	if listen.Type() == js.TypeFunction {
		opts.Listen = func(port int, accept func(net.Conn)) (io.Closer, error) {
			fn := js.FuncOf(func(_ js.Value, a []js.Value) any {
				accept(connOf(arg(a)))
				return nil
			})
			l, err := await(listen.Invoke(port, fn))
			if err != nil {
				fn.Release()
				return nil, err
			}
			return closer(func() { l.Call("close"); fn.Release() }), nil
		}
	}
	if logFn.Type() == js.TypeFunction {
		opts.Logf = func(line string) { logFn.Invoke(line) }
	}
	svc := xray.New(opts)
	kept := ""
	if k := o.Get("kept"); k.Type() == js.TypeObject && k.Get("config").Type() == js.TypeString {
		kept = k.Get("config").String()
	}
	xrayMu.Lock()
	xrayService, xraySave, xrayKept = svc, o.Get("save"), kept
	xrayMu.Unlock()
	if kept != "" {
		// As a service at boot: the config xray up left starts again.
		go func() {
			text, err := await(readFile.Invoke(kept))
			if err == nil && (text.IsNull() || text.IsUndefined()) {
				err = errors.New("no such file")
			}
			if err == nil {
				_, err = svc.Up(kept, []byte(text.String()))
			}
			if err != nil {
				msg := fmt.Sprintf("app: Xray did not start again from %s: %v", kept, err)
				js.Global().Get("console").Call("warn", "herdr-chromeos: "+msg)
				if opts.Logf != nil {
					opts.Logf(msg)
				}
			}
		}()
	}
	return nil
}

type closer func()

func (c closer) Close() error { c(); return nil }

func (h *jsHost) Xray() shell.Xray {
	xrayMu.Lock()
	defer xrayMu.Unlock()
	if xrayService == nil {
		return nil
	}
	return shellXray{xrayService}
}

// shellXray is the service as This computer's shell sees it; up and down
// are kept.
type shellXray struct{ s *xray.Service }

func keep(path string) {
	xrayMu.Lock()
	xrayKept = path
	save := xraySave
	xrayMu.Unlock()
	if save.Type() != js.TypeFunction {
		return
	}
	if path == "" {
		save.Invoke(js.Null())
	} else {
		save.Invoke(js.ValueOf(map[string]any{"config": path}))
	}
}

func (x shellXray) Up(path string, config []byte) (shell.XrayStatus, error) {
	st, err := x.s.Up(path, config)
	if err != nil {
		return shell.XrayStatus{}, err
	}
	keep(path)
	return statusOf(st), nil
}

func (x shellXray) Down() error {
	err := x.s.Down()
	xrayMu.Lock()
	was := xrayKept
	xrayMu.Unlock()
	keep("")
	if errors.Is(err, xray.ErrNotUp) && was != "" {
		return nil // it had not started again; now it will not
	}
	return err
}

func (x shellXray) Status() shell.XrayStatus { return statusOf(x.s.Status()) }

func (x shellXray) Check(config []byte) ([]string, error) {
	p, err := xray.Check(config)
	if err != nil {
		return nil, err
	}
	return p.Warnings, nil
}

func (x shellXray) Run(path string, config []byte) (func(), error) {
	if _, err := x.s.Up(path, config); err != nil {
		return nil, err
	}
	return func() { x.s.Down() }, nil
}

func (x shellXray) Log(n int) []string           { return x.s.Log(n) }
func (x shellXray) Follow(f func(string)) func() { return x.s.Follow(f) }
func (x shellXray) Version() []string            { return xray.Version() }

func statusOf(st xray.Status) shell.XrayStatus {
	out := shell.XrayStatus{Running: st.Running, Config: st.Config, Since: st.Since, Warnings: st.Warnings}
	for _, in := range st.Inbounds {
		out.Inbounds = append(out.Inbounds, shell.XrayInbound{Tag: in.Tag, Protocol: in.Protocol, Address: in.Address, Listener: in.Listener})
	}
	return out
}
