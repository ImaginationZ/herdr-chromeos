//go:build js && wasm && herdr_tailscale

package main

// The page's UDP as the tailnet's (go/tailnet/udp.go): herdrSsh.tailnet.start
// is given
//
//	udp: {
//	  bind(family, port) { return Promise<UdpBinding> }, // 4 or 6; port 0: any
//	  localAddresses() { return Promise<string[]> },     // the device's own, not loopback
//	}
//
// (src/carrier/carrier.ts UdpBinding: localPort, send(bytes, host, port),
// close, onMessage(listener(bytes, host, port)), onEnd), and with it the
// device reaches peers directly, DERP as the fallback.

import (
	"context"
	"errors"
	"net/netip"
	"sync"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/tailnet"
)

type jsUDPHost struct {
	bind, local js.Value

	mu    sync.Mutex
	addrs []netip.Addr
	at    time.Time
}

// lendPageUDP lends the tailnet the page's UDP, when the page has some.
func lendPageUDP(udp js.Value) {
	if udp.Type() != js.TypeObject || udp.Get("bind").Type() != js.TypeFunction {
		return
	}
	tailnet.LendUDP(&jsUDPHost{bind: udp.Get("bind"), local: udp.Get("localAddresses")})
}

func (h *jsUDPHost) Bind(ctx context.Context, network string, port uint16, recv func([]byte, netip.AddrPort), ended func(error)) (tailnet.UDPSocket, error) {
	family := 4
	if network == "udp6" {
		family = 6
	}
	type opened struct {
		v   js.Value
		err error
	}
	ch := make(chan opened, 1)
	go func() {
		v, err := await(h.bind.Invoke(family, int(port)))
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
		return nil, ctx.Err()
	}
	if o.err != nil {
		return nil, o.err
	}
	b := o.v
	b.Call("onMessage", js.FuncOf(func(_ js.Value, a []js.Value) any {
		if len(a) < 3 {
			return nil
		}
		ip, err := netip.ParseAddr(a[1].String())
		if err != nil {
			return nil
		}
		recv(bytesOf(a[0]), netip.AddrPortFrom(ip.Unmap(), uint16(a[2].Int())))
		return nil
	}))
	b.Call("onEnd", js.FuncOf(func(_ js.Value, a []js.Value) any {
		if r := jsString(arg(a)); r != "" {
			ended(errors.New(r))
		} else {
			ended(nil)
		}
		return nil
	}))
	return jsUDPSocket{b}, nil
}

// LocalAddrs asks the page at most every 10 s: netmon asks often.
func (h *jsUDPHost) LocalAddrs() []netip.Addr {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.at.IsZero() && time.Since(h.at) < 10*time.Second {
		return h.addrs
	}
	h.at = time.Now()
	if h.local.Type() != js.TypeFunction {
		return nil
	}
	ch := make(chan js.Value, 1)
	go func() {
		v, err := await(h.local.Invoke())
		if err != nil {
			v = js.Null()
		}
		ch <- v
	}()
	var v js.Value
	select {
	case v = <-ch:
	case <-time.After(5 * time.Second):
		return h.addrs
	}
	var addrs []netip.Addr
	if v.Type() == js.TypeObject {
		for i := 0; i < v.Length(); i++ {
			if a, err := netip.ParseAddr(v.Index(i).String()); err == nil && !a.IsLoopback() && !a.IsUnspecified() {
				addrs = append(addrs, a.Unmap())
			}
		}
	}
	h.addrs = addrs
	return addrs
}

type jsUDPSocket struct{ b js.Value }

func (s jsUDPSocket) LocalPort() uint16 { return uint16(s.b.Get("localPort").Int()) }

func (s jsUDPSocket) Send(p []byte, to netip.AddrPort) error {
	s.b.Call("send", uint8Array(p), to.Addr().String(), int(to.Port()))
	return nil
}

func (s jsUDPSocket) Close() error {
	s.b.Call("close")
	return nil
}
