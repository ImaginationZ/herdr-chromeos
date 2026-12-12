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
//	  udp: { bind, localAddresses },        // optional: UDP for direct paths (tailnet_udp.go)
//	});
//	await herdrSsh.tailnet.routes(host)     // true: dial it through the tailnet
//	const carrier = await herdrSsh.tailnet.dial(host, port) // a TcpCarrier
//	herdrSsh.tailnet.release();             // the window hidden for long
//
// Settings > Network (app/network.ts) reads and drives the same device as
// This computer's `tailscale` does:
//
//	await herdrSsh.tailnet.status()  // { state, authURL, self: { name, dns, ips }, peers, online }
//	await herdrSsh.tailnet.up({ authKey, loginServer }, browse) // as tailscale up: "running" or "cancelled"
//	herdrSsh.tailnet.cancelUp();     // the up in progress ends
//	await herdrSsh.tailnet.down(); await herdrSsh.tailnet.logout();
//
// This computer's shell reaches the same device as `tailscale`.

import (
	"context"
	"errors"
	"fmt"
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
		"status": js.FuncOf(tailnetStatusJS),
		"up":     js.FuncOf(tailnetUpJS),
		"cancelUp": js.FuncOf(func(js.Value, []js.Value) any {
			cancelGuiUp()
			return nil
		}),
		"down": js.FuncOf(func(js.Value, []js.Value) any {
			return promise(func() (any, error) {
				cancelGuiUp()
				t, err := shellDevice()
				if err != nil {
					return nil, err
				}
				return nil, t.Down()
			})
		}),
		"logout": js.FuncOf(func(js.Value, []js.Value) any {
			return promise(func() (any, error) {
				cancelGuiUp()
				t, err := shellDevice()
				if err != nil {
					return nil, err
				}
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				return nil, t.Logout(ctx)
			})
		}),
		// Not in the callback: Rebind waits on goroutines that need the event loop.
		"refresh": js.FuncOf(func(_ js.Value, args []js.Value) any {
			why := arg(args).String()
			go func() {
				if d := theDevice(); d != nil {
					d.Refresh(why)
				}
			}()
			return nil
		}),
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
	// Before the first node starts: its magicsock binds through the page's UDP from the start.
	lendPageUDP(o.Get("udp"))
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

func (t shellTailnet) Ping(ctx context.Context, host string) (shell.TailnetPing, error) {
	r, err := t.d.Ping(ctx, host)
	return shell.TailnetPing{NodeName: r.NodeName, NodeIP: r.NodeIP, Endpoint: r.Endpoint, DERP: r.DERP, Latency: r.Latency, IsLocal: r.IsLocal, Err: r.Err}, err
}

func (t shellTailnet) Netcheck(ctx context.Context) (shell.TailnetNetReport, error) {
	r, err := t.d.Netcheck(ctx)
	out := shell.TailnetNetReport{Time: r.Time, UDP: r.UDP, IPv4: r.IPv4, IPv6: r.IPv6, IPv6Usable: r.IPv6Usable, OSHasIPv6: r.OSHasIPv6, MappingVariesByDestIP: r.MappingVariesByDestIP, NearestDERP: r.NearestDERP}
	for _, l := range r.Latency {
		out.Latency = append(out.Latency, shell.TailnetRegionLatency{Code: l.Code, Name: l.Name, ID: l.ID, Latency: l.Latency})
	}
	return out, err
}

func (t shellTailnet) Status() shell.TailnetStatus {
	s := t.d.Status()
	peer := func(p tailnet.Peer) shell.TailnetPeer {
		return shell.TailnetPeer{Name: p.Name, DNS: p.DNS, OS: p.OS, User: p.User, IPs: p.IPs, Online: p.Online, Active: p.Active, CurAddr: p.CurAddr, Relay: p.Relay}
	}
	out := shell.TailnetStatus{State: s.State, AuthURL: s.AuthURL, Self: peer(s.Self)}
	for _, p := range s.Peers {
		out.Peers = append(out.Peers, peer(p))
	}
	return out
}

// Settings > Network's calls: the device as the shell sees it (shellTailnet),
// so the page and `tailscale` always agree.

var (
	guiUpMu     sync.Mutex
	guiUpCancel context.CancelFunc
)

func cancelGuiUp() {
	guiUpMu.Lock()
	c := guiUpCancel
	guiUpCancel = nil
	guiUpMu.Unlock()
	if c != nil {
		c()
	}
}

func shellDevice() (shellTailnet, error) {
	d := theDevice()
	if d == nil {
		return shellTailnet{}, tailnet.ErrNotUp
	}
	return shellTailnet{d}, nil
}

func tailnetStatusJS(js.Value, []js.Value) any {
	return promise(func() (any, error) {
		t, err := shellDevice()
		if err != nil {
			return nil, err
		}
		s := t.Status()
		online := 0
		for _, p := range s.Peers {
			if p.Online {
				online++
			}
		}
		return js.ValueOf(map[string]any{
			"state":   s.State,
			"authURL": s.AuthURL,
			"self":    map[string]any{"name": s.Self.Name, "dns": s.Self.DNS, "ips": anyList(s.Self.IPs)},
			"peers":   len(s.Peers),
			"online":  online,
		}), nil
	})
}

// tailnetUpJS is `tailscale up` from the page: it resolves "running" once
// the device runs, or "cancelled" when cancelUp, down or logout ended it;
// browse gets each URL to sign in at ("" while the tailnet's admin has to
// approve the device).
func tailnetUpJS(_ js.Value, args []js.Value) any {
	o := arg(args)
	var browse js.Value
	if len(args) > 1 && args[1].Type() == js.TypeFunction {
		browse = args[1]
	}
	up := shell.TailnetUp{AuthKey: optString(o, "authKey"), LoginServer: optString(o, "loginServer"), Hostname: optString(o, "hostname")}
	return promise(func() (any, error) {
		t, err := shellDevice()
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		cancelGuiUp()
		guiUpMu.Lock()
		guiUpCancel = cancel
		guiUpMu.Unlock()
		err = t.Up(ctx, up, func(url string) {
			if browse.Type() == js.TypeFunction {
				browse.Invoke(url)
			}
		}, nil)
		if errors.Is(err, context.Canceled) {
			return "cancelled", nil
		}
		if err != nil {
			return nil, err
		}
		return "running", nil
	})
}
