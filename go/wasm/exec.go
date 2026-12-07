//go:build js && wasm

package main

import (
	"context"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
)

// runExec is herdrSsh.exec: argv run on this computer as herdr-app's exec
// runs a program there (shell.Exec), for the mods' exec without `on`.
//
//	herdrSsh.exec({ argv, cwd, timeout, host }) → Promise<{ code, stdout, stderr, timedOut }>
//
// stdout and stderr are bytes; it rejects for a program the shell lacks.
func runExec(_ js.Value, args []js.Value) any {
	o := arg(args)
	var argv []string
	if a := o.Get("argv"); a.Type() == js.TypeObject {
		for i := 0; i < a.Length(); i++ {
			argv = append(argv, a.Index(i).String())
		}
	}
	cwd := ""
	if c := o.Get("cwd"); c.Type() == js.TypeString {
		cwd = c.String()
	}
	limit := 30 * time.Second
	if t := o.Get("timeout"); t.Type() == js.TypeNumber && t.Float() > 0 {
		limit = time.Duration(t.Float()) * time.Millisecond
	}
	hostObject := o.Get("host")
	return promise(func() (any, error) {
		host, err := newJSHost(hostObject)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), limit)
		defer cancel()
		code, stdout, stderr, err := shell.Exec(ctx, host, argv, cwd)
		if err != nil {
			return nil, err
		}
		return js.ValueOf(map[string]any{
			"code": code, "stdout": uint8Array([]byte(stdout)), "stderr": uint8Array([]byte(stderr)),
			"timedOut": ctx.Err() != nil,
		}), nil
	})
}
