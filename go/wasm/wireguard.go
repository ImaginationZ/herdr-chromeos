//go:build js && wasm && herdr_wireguard

package main

// herdrSsh.wireguard is the app's WireGuard tunnels (go/wgquick). The page
// starts them once with the tunnels that were up, and asks, for each
// connection, where the host is reached:
//
//	herdrSsh.wireguard.start({
//	  kept: [{ name, path }],             // the tunnels up before, from IndexedDB
//	  save(kept) {...},                   // each change, to keep
//	  read(path) { return Promise<string|null> }, // a file of the app's home
//	  udp(host, port) { return Promise<UdpCarrier> }, // a socket to a peer's endpoint
//	  log(line) {...},                    // optional: wireguard-go's errors
//	});
//	await herdrSsh.wireguard.route(host)  // null: as it is; else { address, tunnel }
//	const carrier = await herdrSsh.wireguard.dial(address, port) // a TcpCarrier
//	herdrSsh.wireguard.release();         // the window hidden for long
//
// Settings > Network (app/network.ts) reads and drives the same tunnels as
// This computer's `wg-quick` and `wg` do, never a key's private half on its
// way to the page's screen:
//
//	await herdrSsh.wireguard.status()          // [{ name, path, addresses, dns, peers: [{ endpoint, allowedIPs, lastHandshake, rx, tx }] }]
//	await herdrSsh.wireguard.up(name, path, text) // as wg-quick up: { warnings }
//	await herdrSsh.wireguard.down(name)
//	await herdrSsh.wireguard.parse(text)       // a file's { warnings }, or rejects as wg-quick up would
//	herdrSsh.wireguard.genkey()                // { privateKey, publicKey }, as wg genkey | wg pubkey
//
// This computer's shell reaches the same tunnels as `wg-quick` and `wg`.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
	"github.com/ImaginationZ/herdr-chromeos/go/wgquick"
)

var (
	wgMu      sync.Mutex
	wgTunnels *wgquick.Tunnels
	wgReady   chan struct{} // closed once the kept tunnels are back up
)

func theTunnels() (*wgquick.Tunnels, chan struct{}) {
	wgMu.Lock()
	defer wgMu.Unlock()
	return wgTunnels, wgReady
}

func wireguardObject() js.Value {
	return js.ValueOf(map[string]any{
		"start": js.FuncOf(wireguardStart),
		"route": js.FuncOf(wireguardRoute),
		"dial":  js.FuncOf(wireguardDial),
		"status": js.FuncOf(func(js.Value, []js.Value) any {
			return promise(func() (any, error) { return wireguardStatusJS(), nil })
		}),
		"up": js.FuncOf(func(_ js.Value, a []js.Value) any {
			name, path, text := jsArg(a, 0), jsArg(a, 1), jsArg(a, 2)
			return promise(func() (any, error) {
				w := guiTunnels()
				if w == nil {
					return nil, wgquick.ErrNoTunnel
				}
				var warnings []string
				if err := w.Up(name, path, text, func(s string) { warnings = append(warnings, s) }); err != nil {
					return nil, err
				}
				return js.ValueOf(map[string]any{"warnings": anyList(warnings)}), nil
			})
		}),
		"down": js.FuncOf(func(_ js.Value, a []js.Value) any {
			name := jsArg(a, 0)
			return promise(func() (any, error) {
				w := guiTunnels()
				if w == nil {
					return nil, wgquick.ErrNoTunnel
				}
				return nil, w.Down(name)
			})
		}),
		"parse": js.FuncOf(func(_ js.Value, a []js.Value) any {
			text := jsArg(a, 0)
			return promise(func() (any, error) {
				var warnings []string
				if _, err := wgquick.Parse(text, func(s string) { warnings = append(warnings, s) }); err != nil {
					return nil, err
				}
				return js.ValueOf(map[string]any{"warnings": anyList(warnings)}), nil
			})
		}),
		"genkey": js.FuncOf(func(js.Value, []js.Value) any {
			return promise(func() (any, error) {
				k, err := wgquick.GenKey()
				if err != nil {
					return nil, err
				}
				return js.ValueOf(map[string]any{"privateKey": k.String(), "publicKey": k.PublicKey().String()}), nil
			})
		}),
		// Not in the callback: Down waits on goroutines that need the event loop.
		"release": js.FuncOf(func(js.Value, []js.Value) any {
			go func() {
				if t, _ := theTunnels(); t != nil {
					t.Release()
				}
			}()
			return nil
		}),
	})
}

func wireguardStart(_ js.Value, args []js.Value) any {
	o := arg(args)
	var kept []wgquick.Kept
	if k := o.Get("kept"); k.Type() == js.TypeObject {
		for i := 0; i < k.Length(); i++ {
			e := k.Index(i)
			if e.Get("name").Type() == js.TypeString && e.Get("path").Type() == js.TypeString {
				kept = append(kept, wgquick.Kept{Name: e.Get("name").String(), Path: e.Get("path").String()})
			}
		}
	}
	save, read, udp := o.Get("save"), o.Get("read"), o.Get("udp")
	var logf func(string, ...any)
	if l := o.Get("log"); l.Type() == js.TypeFunction {
		logf = func(format string, a ...any) { l.Invoke(fmt.Sprintf(format, a...)) }
	}
	t := wgquick.New(wgquick.Options{
		DialUDP: func(ctx context.Context, host string, port int) (wgquick.Datagrams, netip.Addr, error) {
			return dialDatagrams(ctx, udp, host, port)
		},
		Save: func(k []wgquick.Kept) {
			if save.Type() != js.TypeFunction {
				return
			}
			list := make([]any, len(k))
			for i, e := range k {
				list[i] = map[string]any{"name": e.Name, "path": e.Path}
			}
			save.Invoke(js.ValueOf(list))
		},
		Logf: logf,
	})
	ready := make(chan struct{})
	wgMu.Lock()
	wgTunnels, wgReady = t, ready
	wgMu.Unlock()
	// As wg-quick@ units at boot: the tunnels that were up come back, each from its file.
	go func() {
		defer close(ready)
		t.Resume(kept, func(path string) (string, bool, error) {
			v, err := await(read.Invoke(path))
			if err != nil || v.IsNull() || v.IsUndefined() {
				return "", false, err
			}
			return v.String(), true, nil
		})
	}()
	return nil
}

// waitTunnels is the tunnels once the kept ones are back (at most 15 s).
func waitTunnels() *wgquick.Tunnels {
	t, ready := theTunnels()
	if t == nil {
		return nil
	}
	select {
	case <-ready:
	case <-time.After(15 * time.Second):
	}
	return t
}

func wireguardRoute(_ js.Value, args []js.Value) any {
	host := arg(args).String()
	return promise(func() (any, error) {
		t := waitTunnels()
		if t == nil {
			return js.Null(), nil
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		r, err := t.Route(ctx, host)
		if err != nil {
			return nil, err
		}
		if !r.Addr.IsValid() {
			return js.Null(), nil
		}
		return js.ValueOf(map[string]any{"address": r.Addr.String(), "tunnel": r.Tunnel}), nil
	})
}

func wireguardDial(_ js.Value, args []js.Value) any {
	host := arg(args).String()
	port := 22
	if len(args) > 1 {
		port = args[1].Int()
	}
	return promise(func() (any, error) {
		t := waitTunnels()
		if t == nil {
			return nil, wgquick.ErrNoTunnel
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		c, err := t.Dial(ctx, host, port)
		if err != nil {
			return nil, err
		}
		return carrierObject(c), nil
	})
}

// jsDatagrams is the page's UdpCarrier as wgquick's Datagrams: one message
// per datagram each way.
type jsDatagrams struct {
	carrier js.Value
	in      chan []byte
	done    chan struct{}
	once    sync.Once
}

func dialDatagrams(ctx context.Context, udp js.Value, host string, port int) (wgquick.Datagrams, netip.Addr, error) {
	if udp.Type() != js.TypeFunction {
		return nil, netip.Addr{}, errors.New("this page has no UDP carrier")
	}
	type opened struct {
		v   js.Value
		err error
	}
	ch := make(chan opened, 1)
	go func() {
		v, err := await(udp.Invoke(host, port))
		ch <- opened{v, err}
	}()
	var o opened
	select {
	case o = <-ch:
	case <-ctx.Done():
		go func() {
			if late := <-ch; late.err == nil {
				late.v.Call("close")
			}
		}()
		return nil, netip.Addr{}, ctx.Err()
	}
	if o.err != nil {
		return nil, netip.Addr{}, o.err
	}
	d := &jsDatagrams{carrier: o.v, in: make(chan []byte, 256), done: make(chan struct{})}
	o.v.Call("onMessage", js.FuncOf(func(_ js.Value, a []js.Value) any {
		select {
		case d.in <- bytesOf(arg(a)):
		default: // the device is behind: dropped, as UDP does
		}
		return nil
	}))
	o.v.Call("onEnd", js.FuncOf(func(js.Value, []js.Value) any {
		d.once.Do(func() { close(d.done) })
		return nil
	}))
	var addr netip.Addr
	if ra := o.v.Get("remoteAddress"); ra.Type() == js.TypeString {
		addr, _ = netip.ParseAddr(ra.String())
	}
	return d, addr, nil
}

func (d *jsDatagrams) ReadPacket(p []byte) (int, error) {
	select {
	case b := <-d.in:
		return copy(p, b), nil
	case <-d.done:
		return 0, net.ErrClosed
	}
}

func (d *jsDatagrams) WritePacket(p []byte) error {
	select {
	case <-d.done:
		return net.ErrClosed
	default:
	}
	d.carrier.Call("send", uint8Array(p))
	return nil
}

func (d *jsDatagrams) Close() error {
	d.once.Do(func() { close(d.done) })
	d.carrier.Call("close")
	return nil
}

// wireguardStatusJS is the tunnels up, as `wg show` reads them, with each
// one's file; no key, public or private.
func wireguardStatusJS() js.Value {
	w := guiTunnels()
	list := []any{}
	if w == nil {
		return js.ValueOf(list)
	}
	paths := map[string]string{}
	for _, k := range w.t.Kept() {
		paths[k.Name] = k.Path
	}
	for _, st := range w.Status() {
		peers := []any{}
		for _, p := range st.Peers {
			at := int64(0)
			if !p.LastHandshake.IsZero() {
				at = p.LastHandshake.UnixMilli()
			}
			peers = append(peers, map[string]any{"endpoint": p.Endpoint, "allowedIPs": anyList(p.AllowedIPs), "lastHandshake": at, "rx": p.Rx, "tx": p.Tx})
		}
		list = append(list, map[string]any{"name": st.Name, "path": paths[st.Name], "addresses": anyList(st.Addresses), "dns": anyList(st.DNS), "peers": peers})
	}
	return js.ValueOf(list)
}

// shellWireGuard is the tunnels as This computer's shell sees them.
type shellWireGuard struct{ t *wgquick.Tunnels }

func (h *jsHost) WireGuard() shell.WireGuard {
	t := waitTunnels()
	if t == nil {
		return nil
	}
	return shellWireGuard{t}
}

func (w shellWireGuard) Up(name, path, text string, warn func(string)) error {
	return w.t.Up(name, path, text, warn)
}

func (w shellWireGuard) Down(name string) error { return w.t.Down(name) }

func (w shellWireGuard) Status() []shell.WireGuardStatus {
	var out []shell.WireGuardStatus
	for _, st := range w.t.Status() {
		s := shell.WireGuardStatus{Name: st.Name, PublicKey: st.PublicKey.String()}
		for _, a := range st.Addresses {
			s.Addresses = append(s.Addresses, a.String())
		}
		for _, a := range st.DNS {
			s.DNS = append(s.DNS, a.String())
		}
		for _, p := range st.Peers {
			wp := shell.WireGuardPeer{PublicKey: p.PublicKey.String(), PresharedKey: p.PresharedKey, Endpoint: p.Endpoint,
				LastHandshake: p.LastHandshake, Rx: p.Rx, Tx: p.Tx, Keepalive: p.Keepalive}
			for _, a := range p.AllowedIPs {
				wp.AllowedIPs = append(wp.AllowedIPs, a.String())
			}
			s.Peers = append(s.Peers, wp)
		}
		out = append(out, s)
	}
	return out
}

// guiTunnels is the tunnels for Settings > Network once the kept ones are
// back, as the shell gets them; nil before start.
func guiTunnels() *shellWireGuard {
	t := waitTunnels()
	if t == nil {
		return nil
	}
	return &shellWireGuard{t}
}
