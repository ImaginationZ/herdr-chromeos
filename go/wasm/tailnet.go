//go:build js && wasm && herdr_tailscale

package main

// herdrSsh.tailnet is the app's own tailnet device (go/tailnet). The page
// starts it once with what it kept, and asks it, for each connection, whether
// the host is reached through the tailnet:
//
//	herdrSsh.tailnet.start({
//	  kept: { [key]: Uint8Array },          // the device's state, from IndexedDB
//	  save(key, bytesOrNull) {...},         // each change, to keep
//	  log(line) {...},                      // optional: tailscale's own log
//	});
//	await herdrSsh.tailnet.routes(host)     // true: dial it through the tailnet
//	const carrier = await herdrSsh.tailnet.dial(host, port) // a TcpCarrier
//	herdrSsh.tailnet.release();             // the window hidden for long
//
// This computer's shell reaches the same device as `tailscale`.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
	"github.com/ImaginationZ/herdr-chromeos/go/tailnet"
)

var (
	deviceMu sync.Mutex
	device   *tailnet.Device
)

func theDevice() *tailnet.Device {
	deviceMu.Lock()
	defer deviceMu.Unlock()
	return device
}

func tailnetObject() js.Value {
	return js.ValueOf(map[string]any{
		"start":  js.FuncOf(tailnetStart),
		"routes": js.FuncOf(tailnetRoutes),
		"dial":   js.FuncOf(tailnetDial),
		// Not in the callback: Shutdown waits on goroutines that need the event loop.
		"release": js.FuncOf(func(js.Value, []js.Value) any { go tailnetRelease(); return nil }),
	})
}

func tailnetStart(_ js.Value, args []js.Value) any {
	o := arg(args)
	kept := map[string][]byte{}
	if k := o.Get("kept"); k.Type() == js.TypeObject {
		keys := js.Global().Get("Object").Call("keys", k)
		for i := 0; i < keys.Length(); i++ {
			name := keys.Index(i).String()
			kept[name] = bytesOf(k.Get(name))
		}
	}
	save := o.Get("save")
	store := tailnet.NewStore(kept, func(key string, value []byte) {
		if save.Type() != js.TypeFunction {
			return
		}
		if value == nil {
			save.Invoke(key, js.Null())
		} else {
			save.Invoke(key, uint8Array(value))
		}
	})
	var logf func(string, ...any)
	if l := o.Get("log"); l.Type() == js.TypeFunction {
		logf = func(format string, a ...any) { l.Invoke(strings.ReplaceAll(fmt.Sprintf(format, a...), "\x00", " ")) }
	}
	d := tailnet.New(store, logf)
	deviceMu.Lock()
	device = d
	deviceMu.Unlock()
	// As tailscaled at boot: a device that was up joins again.
	go d.Resume()
	return nil
}

func tailnetRelease() {
	if d := theDevice(); d != nil {
		d.Release()
	}
}

// routes waits for a device that was up to join again before it answers, so
// a MagicDNS name dialed right after a start or a release is not missed.
func tailnetRoutes(_ js.Value, args []js.Value) any {
	host := arg(args).String()
	return promise(func() (any, error) {
		d := theDevice()
		if d == nil {
			return false, nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, ok := d.RoutesWait(ctx, host)
		return ok, nil
	})
}

func tailnetDial(_ js.Value, args []js.Value) any {
	host := arg(args).String()
	port := 22
	if len(args) > 1 {
		port = args[1].Int()
	}
	return promise(func() (any, error) {
		d := theDevice()
		if d == nil {
			return nil, tailnet.ErrNotUp
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		c, err := d.Dial(ctx, host, port)
		if err != nil {
			return nil, err
		}
		return carrierObject(c), nil
	})
}

// carrierObject is a net.Conn as the page's TcpCarrier: write, close,
// onData, onEnd. Reading starts at onData; an end before onEnd is kept.
func carrierObject(c net.Conn) js.Value {
	var mu sync.Mutex
	var onEnd js.Value
	var ended *string
	end := func(reason string) {
		mu.Lock()
		if ended != nil {
			mu.Unlock()
			return
		}
		ended = &reason
		cb := onEnd
		mu.Unlock()
		if cb.Type() == js.TypeFunction {
			callEnd(cb, reason)
		}
	}
	writes := make(chan []byte, 1024)
	go func() {
		for b := range writes {
			if _, err := c.Write(b); err != nil {
				c.Close()
				end(err.Error())
				for range writes {
				}
				return
			}
		}
	}()
	var once sync.Once
	closed := false
	return js.ValueOf(map[string]any{
		"write": js.FuncOf(func(_ js.Value, a []js.Value) any {
			mu.Lock()
			defer mu.Unlock()
			if closed {
				return nil
			}
			select {
			case writes <- bytesOf(arg(a)):
			default:
				go c.Close()
			}
			return nil
		}),
		"close": js.FuncOf(func(js.Value, []js.Value) any {
			mu.Lock()
			if !closed {
				closed = true
				close(writes)
			}
			mu.Unlock()
			go c.Close()
			return nil
		}),
		"onData": js.FuncOf(func(_ js.Value, a []js.Value) any {
			cb := arg(a)
			once.Do(func() {
				go func() {
					buf := make([]byte, 32<<10)
					for {
						n, err := c.Read(buf)
						if n > 0 {
							cb.Invoke(uint8Array(buf[:n]))
						}
						if err != nil {
							if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
								end("")
							} else {
								end(err.Error())
							}
							return
						}
					}
				}()
			})
			return nil
		}),
		"onEnd": js.FuncOf(func(_ js.Value, a []js.Value) any {
			cb := arg(a)
			mu.Lock()
			onEnd = cb
			r := ended
			mu.Unlock()
			if r != nil {
				callEnd(cb, *r)
			}
			return nil
		}),
	})
}

func callEnd(cb js.Value, reason string) {
	if reason == "" {
		cb.Invoke()
	} else {
		cb.Invoke(reason)
	}
}

// shellTailnet is the device as This computer's shell sees it.
type shellTailnet struct{ d *tailnet.Device }

func (h *jsHost) Tailnet() shell.Tailnet {
	d := theDevice()
	if d == nil {
		return nil
	}
	return shellTailnet{d}
}

func (t shellTailnet) Up(ctx context.Context, o shell.TailnetUp, browse, notice func(string)) error {
	return t.d.Up(ctx, tailnet.Options{AuthKey: o.AuthKey, Hostname: o.Hostname, ControlURL: o.LoginServer}, browse, notice)
}

func (t shellTailnet) Down() error                      { return t.d.Down() }
func (t shellTailnet) Logout(ctx context.Context) error { return t.d.Logout(ctx) }

func (t shellTailnet) Status() shell.TailnetStatus {
	s := t.d.Status()
	peer := func(p tailnet.Peer) shell.TailnetPeer {
		return shell.TailnetPeer{Name: p.Name, DNS: p.DNS, OS: p.OS, User: p.User, IPs: p.IPs, Online: p.Online}
	}
	out := shell.TailnetStatus{State: s.State, AuthURL: s.AuthURL, Self: peer(s.Self)}
	for _, p := range s.Peers {
		out.Peers = append(out.Peers, peer(p))
	}
	return out
}
