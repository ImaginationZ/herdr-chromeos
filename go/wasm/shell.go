//go:build js && wasm

package main

// herdrSsh.shell runs This computer's shell (go/shell) for one terminal of
// the in-app core; the host object is the app's (app/shell-host.ts):
//
//	const p = herdrSsh.shell({
//	  argv, env, cwd, cols, rows,
//	  write(bytes) {...}, exit(status) {...},
//	  host: { home, readFile, writeFile, remove, files, mkdir, call,
//	          updateMachine, resolve, openCarrier, knownHost, addKnownHost,
//	          keys, deviceKey, adopt, installer },
//	});                       // {error: "cannot start …"} for a program it lacks
//	p.input(bytes); p.resize(cols, rows); p.kill();
//
// A helper in the in-app Linux (app/linux/helpers.ts) also gives the
// streams that are not its terminal, and is told when input is read:
//
//	stdinPipe, stdoutPipe, stderrPipe,  // true: that stream is not the terminal
//	writeErr(bytes) {...},              // stderr, apart from stdout
//	writeTerminal(bytes) {...},         // the terminal itself: echo and questions
//	wants(waiting) {...},               // a command waits on the piped stdin (true), has some (false)
//	p.end();                            // the end of a piped stdin
//
// and exit(status, pending): pending is what was typed at the terminal and
// not read, which the helper gives back to the terminal.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"syscall/js"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
	"github.com/ImaginationZ/herdr-chromeos/go/shell"
	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

type jsWriter struct{ write js.Value }

func (w jsWriter) Write(p []byte) (int, error) {
	if len(p) > 0 {
		w.write.Invoke(uint8Array(p))
	}
	return len(p), nil
}

func startShell(_ js.Value, args []js.Value) any {
	o := arg(args)
	var argv []string
	if a := o.Get("argv"); a.Type() == js.TypeObject {
		for i := 0; i < a.Length(); i++ {
			argv = append(argv, a.Index(i).String())
		}
	}
	if len(argv) > 0 && !shell.Program(argv[0]) {
		// As herdr-core's holder words a program that is not there.
		return js.ValueOf(map[string]any{"error": fmt.Sprintf("cannot start %q: No such file or directory (os error 2)", argv[0])})
	}
	env := map[string]string{}
	if e := o.Get("env"); e.Type() == js.TypeObject {
		keys := js.Global().Get("Object").Call("keys", e)
		for i := 0; i < keys.Length(); i++ {
			k := keys.Index(i).String()
			env[k] = e.Get(k).String()
		}
	}
	cwd := ""
	if c := o.Get("cwd"); c.Type() == js.TypeString {
		cwd = c.String()
	}
	cols, rows := 80, 24
	if c := o.Get("cols"); c.Type() == js.TypeNumber {
		cols = c.Int()
	}
	if r := o.Get("rows"); r.Type() == js.TypeNumber {
		rows = r.Int()
	}
	// A helper's terminal is apart from its stdout, which may be a file: echo goes to the terminal.
	ttyOut := o.Get("write")
	if w := o.Get("writeTerminal"); w.Type() == js.TypeFunction {
		ttyOut = w
	}
	tty := shell.NewTTY(jsWriter{ttyOut}, cols, rows)
	host, err := newJSHost(o.Get("host"))
	if err != nil {
		return js.ValueOf(map[string]any{"error": err.Error()})
	}
	sh := shell.New(host, tty)
	ctx, cancel := context.WithCancel(context.Background())
	exit := o.Get("exit")
	var wants func(bool)
	if w := o.Get("wants"); w.Type() == js.TypeFunction {
		wants = func(waiting bool) { w.Invoke(waiting) }
	}
	var std shell.Stdio
	var pipe *shell.Pipe
	if o.Get("stdinPipe").Truthy() {
		pipe = shell.NewPipe(ctx, wants)
		std.In = pipe
	}
	if o.Get("stdoutPipe").Truthy() {
		std.Out = jsWriter{o.Get("write")}
	} else if !ttyOut.Equal(o.Get("write")) {
		std.Out = shell.Terminal(jsWriter{o.Get("write")})
	}
	if w := o.Get("writeErr"); w.Type() == js.TypeFunction {
		std.Err = jsWriter{w}
		if !o.Get("stderrPipe").Truthy() {
			std.Err = shell.Terminal(std.Err)
		}
	}
	go func() {
		status := sh.RunWith(ctx, argv, env, cwd, std)
		cancel()
		pending := tty.Pending()
		tty.Close()
		exit.Invoke(status, uint8Array(pending))
	}()
	return js.ValueOf(map[string]any{
		"input": js.FuncOf(func(_ js.Value, a []js.Value) any {
			if pipe != nil {
				pipe.Write(bytesOf(arg(a)))
			} else {
				tty.Input(bytesOf(arg(a)))
			}
			return nil
		}),
		"end": js.FuncOf(func(js.Value, []js.Value) any {
			if pipe != nil {
				pipe.Close()
			}
			return nil
		}),
		"resize": js.FuncOf(func(_ js.Value, a []js.Value) any {
			if len(a) >= 2 {
				go tty.Resize(a[0].Int(), a[1].Int())
			}
			return nil
		}),
		"kill": js.FuncOf(func(js.Value, []js.Value) any {
			cancel()
			tty.Close()
			return nil
		}),
	})
}

// jsHost is shell.Host over the app's host object.
type jsHost struct {
	o    js.Value
	home string
}

func newJSHost(o js.Value) (*jsHost, error) {
	return &jsHost{o: o, home: o.Get("home").String()}, nil
}

func (h *jsHost) Home() string { return h.home }

func (h *jsHost) ReadFile(path string) (string, bool, error) {
	v, err := await(h.o.Call("readFile", path))
	if err != nil {
		return "", false, err
	}
	if v.IsNull() || v.IsUndefined() {
		return "", false, nil
	}
	return v.String(), true, nil
}

func (h *jsHost) WriteFile(path, text string, expected *string) error {
	var e any
	if expected != nil {
		e = *expected
	}
	_, err := await(h.o.Call("writeFile", path, text, js.ValueOf(e)))
	return err
}

func (h *jsHost) Remove(path string) error {
	_, err := await(h.o.Call("remove", path))
	return err
}

func (h *jsHost) Mkdir(path string) error {
	_, err := await(h.o.Call("mkdir", path))
	return err
}

func (h *jsHost) Files() ([]string, error) {
	v, err := await(h.o.Call("files"))
	if err != nil {
		return nil, err
	}
	out := make([]string, v.Length())
	for i := range out {
		out[i] = v.Index(i).String()
	}
	return out, nil
}

// reply is what the host's call and updateMachine resolve: hc's result or error.
func reply(v js.Value, err error) (json.RawMessage, error) {
	if err != nil {
		return nil, err
	}
	var r struct {
		Result json.RawMessage `json:"result"`
		Error  *shell.RPCError `json:"error"`
	}
	if err := json.Unmarshal([]byte(v.String()), &r); err != nil {
		return nil, err
	}
	if r.Error != nil {
		return nil, r.Error
	}
	return r.Result, nil
}

func (h *jsHost) Call(method string, params any) (json.RawMessage, error) {
	b, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	return reply(await(h.o.Call("call", method, string(b))))
}

func (h *jsHost) UpdateMachine(name string) (json.RawMessage, error) {
	return reply(await(h.o.Call("updateMachine", name)))
}

func (h *jsHost) Resolve(target string) (shell.Resolved, error) {
	v, err := await(h.o.Call("resolve", target))
	if err != nil {
		return shell.Resolved{}, err
	}
	r := shell.Resolved{Alias: v.Get("alias").String(), Host: v.Get("host").String(), Port: v.Get("port").Int(), User: v.Get("user").String()}
	if p := v.Get("proxy"); p.Type() == js.TypeObject {
		r.Proxy = &proxydial.Proxy{Kind: p.Get("kind").String(), Port: p.Get("port").Int()}
	}
	return r, nil
}

func (h *jsHost) Dial(host string, port int) (net.Conn, error) {
	carrier, err := await(h.o.Call("openCarrier", host, port))
	if err != nil {
		return nil, err
	}
	conn := newJSConn(carrier.Get("write"), carrier.Get("close"))
	carrier.Call("onData", js.FuncOf(func(_ js.Value, a []js.Value) any {
		conn.push(bytesOf(arg(a)))
		return nil
	}))
	carrier.Call("onEnd", js.FuncOf(func(_ js.Value, a []js.Value) any {
		conn.ended(jsString(arg(a)))
		return nil
	}))
	return conn, nil
}

func keyInfo(k sshlink.HostKey) js.Value {
	return js.ValueOf(map[string]any{"address": k.Address, "type": k.Type, "fingerprint": k.Fingerprint, "key": uint8Array(k.Key)})
}

func (h *jsHost) KnownHost(name string, k sshlink.HostKey) (shell.Known, error) {
	v, err := await(h.o.Call("knownHost", name, keyInfo(k)))
	if err != nil {
		return shell.Known{}, err
	}
	known := shell.Known{Status: v.Get("status").String()}
	if t := v.Get("type"); t.Type() == js.TypeString {
		known.Type = t.String()
	}
	if f := v.Get("fingerprint"); f.Type() == js.TypeString {
		known.Fingerprint = f.String()
	}
	if known.Status == "" {
		return known, errors.New("known_hosts gave no answer")
	}
	return known, nil
}

func (h *jsHost) AddKnownHost(name string, k sshlink.HostKey) error {
	_, err := await(h.o.Call("addKnownHost", name, keyInfo(k)))
	return err
}

func (h *jsHost) Keys() ([]byte, []ssh.Signer, error) {
	v, err := await(h.o.Call("keys"))
	if err != nil {
		return nil, nil, err
	}
	var signers []ssh.Signer
	if list := v.Get("signers"); list.Type() == js.TypeObject {
		for i := 0; i < list.Length(); i++ {
			s, err := newJSSigner(list.Index(i))
			if err != nil {
				return nil, nil, err
			}
			signers = append(signers, s)
		}
	}
	return bytesOf(v.Get("privateKey")), signers, nil
}

func (h *jsHost) DeviceKey() (string, string) {
	v, err := await(h.o.Call("deviceKey"))
	if err != nil {
		return "", ""
	}
	return jsString(v.Get("line")), jsString(v.Get("fingerprint"))
}

func (h *jsHost) Adopt(address string, c *sshlink.Client) {
	h.o.Call("adopt", address, clientObject(c))
}

func (h *jsHost) Installer() string { return jsString(h.o.Get("installer")) }
