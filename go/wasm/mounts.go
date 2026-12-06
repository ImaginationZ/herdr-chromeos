//go:build js && wasm

package main

// The host's `mounts` (app/folders.ts, Folders.shellMounts): the folders
// picked in ChromeOS's picker, as the shell's Mounts. Each call returns a
// promise; a rejection carries `code` (ENOENT, EEXIST, EISDIR, ENOTDIR,
// ENOTEMPTY, EREVOKED, EGONE, ECANCELED, EXDEV) for the shell's errors.

import (
	"context"
	"errors"
	"syscall/js"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/shell"
)

type jsMounts struct{ o js.Value }

func (h *jsHost) Mounts() shell.Mounts {
	m := h.o.Get("mounts")
	if m.Type() != js.TypeObject {
		return nil
	}
	return jsMounts{m}
}

// awaitMount awaits a mount call and maps its rejection's code to the shell's errors.
func awaitMount(p js.Value) (js.Value, error) {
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
		e := arg(a)
		code := ""
		if e.Type() == js.TypeObject {
			if c := e.Get("code"); c.Type() == js.TypeString {
				code = c.String()
			}
		}
		ch <- result{err: mountError(code, jsString(e))}
		return nil
	})
	p.Call("then", ok, fail)
	r := <-ch
	ok.Release()
	fail.Release()
	return r.v, r.err
}

func mountError(code, message string) error {
	switch code {
	case "ENOENT":
		return shell.ErrNoEntry
	case "EEXIST":
		return shell.ErrEntryExists
	case "EISDIR":
		return shell.ErrIsDir
	case "ENOTDIR":
		return shell.ErrNotDir
	case "ENOTEMPTY":
		return shell.ErrNotEmpty
	case "EREVOKED":
		return shell.ErrRevoked
	case "EGONE":
		return shell.ErrGone
	case "ECANCELED":
		return shell.ErrCancelled
	case "EXDEV":
		return shell.ErrCrossMount
	}
	return errors.New(message)
}

func mountOf(v js.Value) shell.Mount {
	return shell.Mount{Name: jsString(v.Get("name")), Label: jsString(v.Get("label")), Dir: v.Get("dir").Truthy(), Access: jsString(v.Get("access"))}
}

func entryOf(v js.Value) shell.Entry {
	e := shell.Entry{Name: jsString(v.Get("name")), Dir: v.Get("dir").Truthy()}
	if s := v.Get("size"); s.Type() == js.TypeNumber {
		e.Size = int64(s.Float())
	}
	return e
}

func (m jsMounts) List() ([]shell.Mount, error) {
	v, err := awaitMount(m.o.Call("list"))
	if err != nil {
		return nil, err
	}
	out := make([]shell.Mount, v.Length())
	for i := range out {
		out[i] = mountOf(v.Index(i))
	}
	return out, nil
}

func (m jsMounts) Pick(name string) (shell.Mount, error) {
	v, err := awaitMount(m.o.Call("pick", name))
	if err != nil {
		return shell.Mount{}, err
	}
	return mountOf(v), nil
}

func (m jsMounts) Allow(name string) (shell.Mount, error) {
	v, err := awaitMount(m.o.Call("allow", name))
	if err != nil {
		return shell.Mount{}, err
	}
	return mountOf(v), nil
}

func (m jsMounts) Unmount(name string) error {
	_, err := awaitMount(m.o.Call("unmount", name))
	return err
}

func (m jsMounts) Stat(path string) (shell.Entry, error) {
	v, err := awaitMount(m.o.Call("stat", path))
	if err != nil {
		return shell.Entry{}, err
	}
	return entryOf(v), nil
}

func (m jsMounts) ReadDir(path string) ([]shell.Entry, error) {
	v, err := awaitMount(m.o.Call("readDir", path))
	if err != nil {
		return nil, err
	}
	out := make([]shell.Entry, v.Length())
	for i := range out {
		out[i] = entryOf(v.Index(i))
	}
	return out, nil
}

func (m jsMounts) ReadFile(path string) (string, error) {
	v, err := awaitMount(m.o.Call("readFile", path))
	if err != nil {
		return "", err
	}
	return string(bytesOf(v)), nil
}

func (m jsMounts) WriteFile(path, data string, expected *string) error {
	e := js.Null()
	if expected != nil {
		e = uint8Array([]byte(*expected))
	}
	_, err := awaitMount(m.o.Call("writeFile", path, uint8Array([]byte(data)), e))
	return err
}

func (m jsMounts) Remove(path string, recursive bool) error {
	_, err := awaitMount(m.o.Call("remove", path, recursive))
	return err
}

func (m jsMounts) Mkdir(path string) error {
	_, err := awaitMount(m.o.Call("mkdir", path))
	return err
}

func (m jsMounts) Rename(from, to string) error {
	_, err := awaitMount(m.o.Call("rename", from, to))
	return err
}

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
