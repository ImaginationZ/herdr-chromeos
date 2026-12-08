//go:build js && wasm

package main

// herdrSsh.proxy is a ~/.ssh/config ProxyCommand of the one form the app
// takes, `nc -X 5|connect -x 127.0.0.1:PORT %h %p` (app/ssh-config.ts),
// done as nc would (go/proxydial): a connection to the app's own loopback,
// where the app's Xray listens, asking for host:port.
//
//	const carrier = await herdrSsh.proxy({ kind: "socks5" | "http", port }, host, port) // a TcpCarrier

import (
	"context"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
)

func proxyDial(_ js.Value, args []js.Value) any {
	p := proxydial.Proxy{Kind: jsString(arg(args).Get("kind")), Port: arg(args).Get("port").Int()}
	host, port := args[1].String(), args[2].Int()
	return promise(func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		c, err := proxydial.Dial(ctx, p, host, port)
		if err != nil {
			return nil, err
		}
		return carrierObject(c), nil
	})
}
