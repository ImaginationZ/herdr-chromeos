//go:build js && wasm

// Command mini is a size probe: minivless over crypto/tls and a WebSocket.
package main

import (
	"context"
	"crypto/tls"
	"syscall/js"

	"herdr-chromeos/spike/networks/xray/minivless"
)

func main() {
	js.Global().Set("probe", js.FuncOf(func(_ js.Value, a []js.Value) any {
		var id [16]byte
		go minivless.DialTLS(context.Background(), nil, &tls.Config{}, id, a[1].String())
		go minivless.DialWebSocket(context.Background(), a[0].String(), id, a[1].String())
		return nil
	}))
	select {}
}
