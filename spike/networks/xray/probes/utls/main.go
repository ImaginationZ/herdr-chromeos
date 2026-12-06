//go:build js && wasm

// Command utls is a size probe: minivless over uTLS with Chrome's hello.
package main

import (
	"context"
	"net"
	"syscall/js"

	utls "github.com/refraction-networking/utls"
	"herdr-chromeos/spike/networks/xray/minivless"
)

func main() {
	js.Global().Set("probe", js.FuncOf(func(_ js.Value, a []js.Value) any {
		var c net.Conn
		u := utls.UClient(c, &utls.Config{ServerName: a[0].String()}, utls.HelloChrome_Auto)
		go u.HandshakeContext(context.Background())
		var id [16]byte
		go minivless.Client(u, id, a[1].String())
		return nil
	}))
	select {}
}
