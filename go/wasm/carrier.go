//go:build js && wasm

package main

// A net.Conn and the page's TcpCarrier (src/carrier/carrier.ts), each as
// the other: for connections Go makes (the tailnet's, a WireGuard tunnel's,
// a ProxyCommand's) and ones the page hands Go (Xray's outbound carriers, its
// loopback listener's).

import (
	"errors"
	"io"
	"net"
	"sync"
	"syscall/js"
)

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

// connOf is a page's TcpCarrier as a net.Conn.
func connOf(carrier js.Value) net.Conn {
	conn := newJSConn(carrier.Get("write"), carrier.Get("close"))
	carrier.Call("onData", js.FuncOf(func(_ js.Value, a []js.Value) any {
		conn.push(bytesOf(arg(a)))
		return nil
	}))
	carrier.Call("onEnd", js.FuncOf(func(_ js.Value, a []js.Value) any {
		conn.ended(jsString(arg(a)))
		return nil
	}))
	return conn
}
