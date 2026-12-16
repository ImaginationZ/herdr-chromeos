//go:build js && wasm

// Command wasm exposes sshlink to JavaScript as globalThis.herdrSsh. The
// page owns the TCP socket (Chrome's TCPSocket, or Node's net.Socket in
// tests) and the UI; Go owns the SSH protocol. No call blocks the event
// loop: every blocking step runs in a goroutine and answers with a Promise.
//
//	const s = herdrSsh.open({
//	  address, user, privateKey, passphrase, keepAliveMs,
//	  signers: [{ publicKey, sign(data) { return Promise<Uint8Array> } }], // offered after privateKey
//	  write(bytes) {...}, close() {...},       // the TCP socket, owned by JS
//	  checkHostKey(info) { return Promise<boolean> },
//	});
//	socket data → s.feed(bytes); socket end → s.ended(reason)
//	const client = await s.ready;               // { exec, probe, close, done }
//	const ch = await client.exec("hc connect", { onData(bytes), onClose(error, status) });
//	ch.write(bytes); ch.closeWrite(); ch.close();
//
// herdrSsh.shell runs This computer's shell for one terminal (shell.go), and
// herdrSsh.exec one command in it with no terminal (exec.go);
// herdrSsh.tailnet is the app's own tailnet device (tailnet.go), in builds
// with Tailscale; undefined in others (tailnet_none.go). herdrSsh.xray is
// the app's Xray (xray.go), in builds with Xray; undefined in others
// (xray_none.go). herdrSsh.proxy dials through a loopback proxy, as a
// ProxyCommand of nc -x would (proxy.go). herdrSsh.helpers names the
// commands the in-app Linux's helper runs in the shell (shell.Helpers).
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

func main() {
	js.Global().Set("herdrSsh", js.ValueOf(map[string]any{
		"open":    js.FuncOf(open),
		"shell":   js.FuncOf(startShell),
		"exec":    js.FuncOf(runExec),
		"tailnet": tailnetObject(),
		"xray":    xrayObject(),
		"proxy":   js.FuncOf(proxyDial),
		// The commands the in-app Linux's helper runs here (shell.Helpers).
		"helpers": helperNames(),
		"version": "1",

		// The app's WireGuard tunnels (wireguard.go), in builds with WireGuard; undefined in others.
		"wireguard": wireguardObject(),
	}))
	select {} // keep the runtime alive for callbacks
}

func helperNames() any {
	names := []any{}
	for _, n := range shell.Helpers() {
		names = append(names, n)
	}
	return names
}

// promise runs f in a goroutine and settles a JS Promise with its result.
func promise(f func() (any, error)) js.Value {
	var handler js.Func
	handler = js.FuncOf(func(_ js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			defer handler.Release()
			v, err := f()
			if err != nil {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
				return
			}
			resolve.Invoke(v)
		}()
		return nil
	})
	return js.Global().Get("Promise").New(handler)
}

// await blocks the goroutine until a JS Promise settles.
func await(p js.Value) (js.Value, error) {
	type result struct {
		v   js.Value
		err error
	}
	ch := make(chan result, 1)
	var ok, fail js.Func
	ok = js.FuncOf(func(_ js.Value, a []js.Value) any {
		ch <- result{v: arg(a)}
		return nil
	})
	fail = js.FuncOf(func(_ js.Value, a []js.Value) any {
		ch <- result{err: errors.New(jsString(arg(a)))}
		return nil
	})
	p.Call("then", ok, fail)
	r := <-ch
	ok.Release()
	fail.Release()
	return r.v, r.err
}

func arg(a []js.Value) js.Value {
	if len(a) == 0 {
		return js.Undefined()
	}
	return a[0]
}

func jsString(v js.Value) string {
	if v.IsUndefined() || v.IsNull() {
		return ""
	}
	if v.Type() == js.TypeObject && !v.Get("message").IsUndefined() {
		return v.Get("message").String()
	}
	return v.String()
}

func bytesOf(v js.Value) []byte {
	if v.IsUndefined() || v.IsNull() {
		return nil
	}
	b := make([]byte, v.Get("length").Int())
	js.CopyBytesToGo(b, v)
	return b
}

func uint8Array(b []byte) js.Value {
	u := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(u, b)
	return u
}

func open(_ js.Value, args []js.Value) any {
	o := arg(args)
	conn := newJSConn(o.Get("write"), o.Get("close"))
	check := o.Get("checkHostKey")
	cfg := sshlink.Config{
		Address:    o.Get("address").String(),
		User:       o.Get("user").String(),
		PrivateKey: bytesOf(o.Get("privateKey")),
		Passphrase: bytesOf(o.Get("passphrase")),
		CheckHostKey: func(k sshlink.HostKey) error {
			answer, err := await(check.Invoke(js.ValueOf(map[string]any{
				"address": k.Address, "type": k.Type, "fingerprint": k.Fingerprint, "key": uint8Array(k.Key),
			})))
			if err != nil {
				return err
			}
			if !answer.Truthy() {
				return errors.New("not trusted")
			}
			return nil
		},
	}
	var signerErr error
	if list := o.Get("signers"); list.Type() == js.TypeObject {
		for i := 0; i < list.Length() && signerErr == nil; i++ {
			var s ssh.Signer
			if s, signerErr = newJSSigner(list.Index(i)); signerErr == nil {
				cfg.Signers = append(cfg.Signers, s)
			}
		}
	}
	if ms := o.Get("keepAliveMs"); ms.Type() == js.TypeNumber {
		cfg.KeepAlive = time.Duration(ms.Int()) * time.Millisecond
	}
	timeout := 30 * time.Second
	if ms := o.Get("timeoutMs"); ms.Type() == js.TypeNumber {
		timeout = time.Duration(ms.Int()) * time.Millisecond
	}
	ready := promise(func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		if signerErr != nil {
			conn.Close()
			return nil, signerErr
		}
		c, err := sshlink.Open(ctx, conn, cfg)
		if err != nil {
			return nil, err
		}
		return clientObject(c), nil
	})
	return js.ValueOf(map[string]any{
		"feed": js.FuncOf(func(_ js.Value, a []js.Value) any {
			conn.push(bytesOf(arg(a)))
			return nil
		}),
		"ended": js.FuncOf(func(_ js.Value, a []js.Value) any {
			conn.ended(jsString(arg(a)))
			return nil
		}),
		"ready": ready,
	})
}

// jsSigner is a key the page holds (the older WebCrypto key): Go
// sees its public half and asks the page for each signature.
type jsSigner struct {
	public ssh.PublicKey
	sign   js.Value
}

func newJSSigner(s js.Value) (ssh.Signer, error) {
	pub, err := ssh.ParsePublicKey(bytesOf(s.Get("publicKey")))
	if err != nil {
		return nil, fmt.Errorf("the device key: %w", err)
	}
	if pub.Type() != ssh.KeyAlgoED25519 {
		return nil, fmt.Errorf("the device key is %s, not %s", pub.Type(), ssh.KeyAlgoED25519)
	}
	return &jsSigner{public: pub, sign: s.Get("sign")}, nil
}

func (s *jsSigner) PublicKey() ssh.PublicKey { return s.public }

func (s *jsSigner) Sign(_ io.Reader, data []byte) (*ssh.Signature, error) {
	v, err := await(s.sign.Invoke(uint8Array(data)))
	if err != nil {
		return nil, fmt.Errorf("the device key did not sign: %w", err)
	}
	sig := bytesOf(v)
	if len(sig) != 64 {
		return nil, fmt.Errorf("the device key gave a %d-byte signature", len(sig))
	}
	return &ssh.Signature{Format: ssh.KeyAlgoED25519, Blob: sig}, nil
}

func clientObject(c *sshlink.Client) js.Value {
	done := promise(func() (any, error) {
		<-c.Done()
		return c.Err().Error(), nil
	})
	return js.ValueOf(map[string]any{
		"exec": js.FuncOf(func(_ js.Value, a []js.Value) any {
			command := a[0].String()
			var cb js.Value
			if len(a) > 1 {
				cb = a[1]
			}
			return promise(func() (any, error) {
				e, err := c.Exec(context.Background(), command)
				if err != nil {
					return nil, err
				}
				return execObject(e, cb), nil
			})
		}),
		"probe": js.FuncOf(func(_ js.Value, a []js.Value) any {
			ms := 10000
			if len(a) > 0 && a[0].Type() == js.TypeNumber {
				ms = a[0].Int()
			}
			return promise(func() (any, error) {
				ctx, cancel := context.WithTimeout(context.Background(), time.Duration(ms)*time.Millisecond)
				defer cancel()
				return nil, c.Probe(ctx)
			})
		}),
		"close": js.FuncOf(func(js.Value, []js.Value) any {
			go c.Close()
			return nil
		}),
		"done": done,
	})
}

func execObject(e *sshlink.Exec, cb js.Value) js.Value {
	onData, onClose := js.Undefined(), js.Undefined()
	if cb.Type() == js.TypeObject {
		onData, onClose = cb.Get("onData"), cb.Get("onClose")
	}
	// writes keep their order and never block the event loop
	writes := make(chan []byte, 1024)
	go func() {
		for b := range writes {
			if b == nil {
				e.CloseWrite()
				for range writes {
				}
				return
			}
			if _, err := e.Write(b); err != nil {
				e.Close()
				for range writes {
				}
				return
			}
		}
	}()
	closedWrite := false
	go func() {
		buf := make([]byte, 64<<10)
		var readErr error
		for {
			n, err := e.Read(buf)
			if n > 0 && onData.Type() == js.TypeFunction {
				onData.Invoke(uint8Array(buf[:n]))
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					readErr = err
				}
				break
			}
		}
		werr := e.Wait()
		status := 0
		var exit *ssh.ExitError
		var missing *ssh.ExitMissingError
		switch {
		case werr == nil:
		case errors.As(werr, &exit):
			status = exit.ExitStatus()
			if readErr == nil {
				readErr = fmt.Errorf("exited with status %d%s", status, stderrSuffix(e))
			}
		case errors.As(werr, &missing):
			status = -1
			if readErr == nil {
				readErr = errors.New("the channel ended without an exit status")
			}
		default:
			status = -1
			if readErr == nil {
				readErr = werr
			}
		}
		if onClose.Type() == js.TypeFunction {
			if readErr != nil {
				onClose.Invoke(readErr.Error(), status)
			} else {
				onClose.Invoke(js.Null(), status)
			}
		}
	}()
	return js.ValueOf(map[string]any{
		"write": js.FuncOf(func(_ js.Value, a []js.Value) any {
			if closedWrite {
				return false
			}
			select {
			case writes <- bytesOf(arg(a)):
				return true
			default:
				return false // more than 1024 writes queued: the far end stalled
			}
		}),
		"closeWrite": js.FuncOf(func(js.Value, []js.Value) any {
			if !closedWrite {
				closedWrite = true
				writes <- nil
			}
			return nil
		}),
		"close": js.FuncOf(func(js.Value, []js.Value) any {
			go e.Close()
			return nil
		}),
		"stderr": js.FuncOf(func(js.Value, []js.Value) any { return e.Stderr() }),
	})
}

func stderrSuffix(e *sshlink.Exec) string {
	if s := e.Stderr(); s != "" {
		if len(s) > 200 {
			s = s[:200]
		}
		return ": " + s
	}
	return ""
}
