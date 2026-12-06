package shell

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"sort"
	"strings"
	"time"

	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// The shell's files are the app's home, a tree of text files in the app's
// storage, its folders implied by the files in them; and, at /mnt, the
// folders the person picked in ChromeOS's picker (Mounts). `/` and `/home`
// exist so that `cd /` and `ls /home` mean what they do on a laptop;
// nothing else lives outside the home and /mnt.

type fileFS struct{ host Host }

// abs is p made absolute against dir, cleaned; `~` is the home.
func (f fileFS) abs(dir, p string) string {
	home := f.host.Home()
	switch {
	case p == "~":
		p = home
	case strings.HasPrefix(p, "~/"):
		p = home + p[1:]
	case !strings.HasPrefix(p, "/"):
		p = path.Join(dir, p)
	}
	return path.Clean(p)
}

func (f fileFS) inHome(p string) bool {
	home := f.host.Home()
	return p == home || strings.HasPrefix(p, home+"/")
}

// mounts is the picked folders, nil where the host has none.
func (f fileFS) mounts() Mounts { return f.host.Mounts() }

// inMnt: p is /mnt or in it, and the host mounts picked folders.
func (f fileFS) inMnt(p string) bool {
	return f.mounts() != nil && (p == MountRoot || strings.HasPrefix(p, MountRoot+"/"))
}

// mountOf is the name of the mount p is in ("" for /mnt itself), and
// whether p is that mount's root, /mnt/<name>.
func mountOf(p string) (name string, root bool) {
	rest := strings.TrimPrefix(strings.TrimPrefix(p, MountRoot), "/")
	name, deeper, _ := strings.Cut(rest, "/")
	return name, name != "" && deeper == ""
}

// writable: a write may land at p (the home's, or inside a mount).
func (f fileFS) writable(p string) bool {
	if f.inHome(p) {
		return true
	}
	name, _ := mountOf(p)
	return f.inMnt(p) && name != ""
}

// mountError is a mount's error with what to type about it.
type mountError struct {
	name string
	err  error
}

func (e *mountError) Error() string {
	at, _ := syntax.Quote(MountRoot+"/"+e.name, syntax.LangPOSIX)
	switch {
	case errors.Is(e.err, ErrRevoked):
		return fmt.Sprintf("%v; type mount %s to allow it again", e.err, at)
	case errors.Is(e.err, ErrGone):
		return fmt.Sprintf("%v; type umount %s, then mount %s to pick it again", e.err, at, at)
	}
	return e.err.Error()
}

func (e *mountError) Unwrap() error { return e.err }

// mountErr adds to a mount's error what to type about it.
func mountErr(p string, err error) error {
	if errors.Is(err, ErrRevoked) || errors.Is(err, ErrGone) {
		name, _ := mountOf(p)
		return &mountError{name: name, err: err}
	}
	return err
}

// read reads a file: ok is false when there is none (or it is a folder).
func (f fileFS) read(p string) (text string, ok bool, err error) {
	if !f.inMnt(p) {
		return f.host.ReadFile(p)
	}
	if p == MountRoot {
		return "", false, nil
	}
	data, err := f.mounts().ReadFile(p)
	switch {
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, ErrIsDir):
		return "", false, nil
	case err != nil:
		return "", false, mountErr(p, err)
	}
	return data, true, nil
}

// write writes a file if it still holds expected (nil: if there is none).
func (f fileFS) write(p, text string, expected *string) error {
	if !f.inMnt(p) {
		return f.host.WriteFile(p, text, expected)
	}
	if name, root := mountOf(p); name == "" || root {
		if _, err := f.mounts().Stat(p); err != nil || name == "" {
			return fmt.Errorf("only a folder picked in ChromeOS goes in %s: mount %s/NAME", MountRoot, MountRoot)
		}
	}
	return mountErr(p, f.mounts().WriteFile(p, text, expected))
}

// remove removes a file, or an empty folder the shell made.
func (f fileFS) remove(p string) error {
	if !f.inMnt(p) {
		return f.host.Remove(p)
	}
	return mountErr(p, f.mounts().Remove(p, false))
}

// removeTree removes a folder and everything in it.
func (f fileFS) removeTree(p string) error {
	if f.inMnt(p) {
		return mountErr(p, f.mounts().Remove(p, true))
	}
	files, err := f.host.Files()
	if err != nil {
		return err
	}
	for _, file := range files {
		if file == p+"/" || strings.HasPrefix(file, p+"/") {
			if err := f.host.Remove(file); err != nil {
				return fmt.Errorf("cannot remove '%s': %v", f.show(strings.TrimSuffix(file, "/")), err)
			}
		}
	}
	return nil
}

func (f fileFS) mkdir(p string) error {
	if !f.inMnt(p) {
		return f.host.Mkdir(p)
	}
	if name, root := mountOf(p); name == "" || root {
		return fmt.Errorf("only a folder picked in ChromeOS goes in %s: mount %s/NAME", MountRoot, MountRoot)
	}
	return mountErr(p, f.mounts().Mkdir(p))
}

// mkdirAll makes a folder in a mount and each folder above it that is missing.
func (f fileFS) mkdirAll(p string) error {
	name, _ := mountOf(p)
	at := MountRoot + "/" + name
	for _, part := range strings.Split(strings.TrimPrefix(strings.TrimPrefix(p, at), "/"), "/") {
		if part == "" {
			continue
		}
		at += "/" + part
		exists, dir, _, err := f.stat(at)
		switch {
		case err != nil:
			return err
		case exists && !dir:
			return ErrNotDir
		case !exists:
			if err := f.mkdir(at); err != nil {
				return err
			}
		}
	}
	return nil
}

// rename moves a file in place where both ends are in one mount;
// ErrCrossMount anywhere else (the caller copies).
func (f fileFS) rename(from, to string) error {
	if !f.inMnt(from) || !f.inMnt(to) {
		return ErrCrossMount
	}
	a, _ := mountOf(from)
	b, _ := mountOf(to)
	if a != b {
		return ErrCrossMount
	}
	return mountErr(from, f.mounts().Rename(from, to))
}

// show writes a path as the shell shows it: ~ for the home.
func (f fileFS) show(p string) string {
	home := f.host.Home()
	if p == home {
		return "~"
	}
	if strings.HasPrefix(p, home+"/") {
		return "~" + p[len(home):]
	}
	return p
}

type entry struct {
	name string
	dir  bool
	size int
}

// stat says what p is: a folder, a file (its size), or nothing.
func (f fileFS) stat(p string) (exists, dir bool, size int, err error) {
	home := f.host.Home()
	if p == "/" || p == home || strings.HasPrefix(home, p+"/") {
		return true, true, 0, nil
	}
	if f.inMnt(p) {
		if p == MountRoot {
			return true, true, 0, nil
		}
		e, err := f.mounts().Stat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return false, false, 0, nil
		}
		if err != nil {
			return false, false, 0, mountErr(p, err)
		}
		return true, e.Dir, int(e.Size), nil
	}
	if !f.inHome(p) {
		return false, false, 0, nil
	}
	text, ok, err := f.host.ReadFile(p)
	if err != nil {
		return false, false, 0, err
	}
	if ok {
		return true, false, len(text), nil
	}
	files, err := f.host.Files()
	if err != nil {
		return false, false, 0, err
	}
	for _, file := range files {
		if strings.HasPrefix(file, p+"/") {
			return true, true, 0, nil
		}
	}
	return false, false, 0, nil
}

// list is a folder's entries, sorted by name.
func (f fileFS) list(p string) ([]entry, error) {
	home := f.host.Home()
	if f.inMnt(p) {
		if p == MountRoot {
			mounts, err := f.mounts().List()
			if err != nil {
				return nil, err
			}
			out := make([]entry, 0, len(mounts))
			for _, m := range mounts {
				out = append(out, entry{name: m.Name, dir: m.Dir})
			}
			return out, nil
		}
		entries, err := f.mounts().ReadDir(p)
		if err != nil {
			return nil, mountErr(p, err)
		}
		out := make([]entry, 0, len(entries))
		for _, e := range entries {
			out = append(out, entry{name: e.Name, dir: e.Dir, size: int(e.Size)})
		}
		sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name })
		return out, nil
	}
	if !f.inHome(p) {
		if p == "/" || strings.HasPrefix(home, p+"/") {
			next := strings.SplitN(strings.TrimPrefix(home, strings.TrimSuffix(p, "/")+"/"), "/", 2)[0]
			out := []entry{{name: next, dir: true}}
			if p == "/" && f.mounts() != nil {
				out = append(out, entry{name: strings.TrimPrefix(MountRoot, "/"), dir: true})
				sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name })
			}
			return out, nil
		}
		return nil, nil
	}
	files, err := f.host.Files()
	if err != nil {
		return nil, err
	}
	seen := map[string]*entry{}
	for _, file := range files {
		if !strings.HasPrefix(file, p+"/") {
			continue
		}
		rest := file[len(p)+1:]
		if rest == "" {
			continue
		}
		name, more, deeper := strings.Cut(rest, "/")
		e := seen[name]
		if e == nil {
			e = &entry{name: name}
			seen[name] = e
		}
		if deeper {
			e.dir = true
			_ = more
		} else if text, ok, err := f.host.ReadFile(file); err == nil && ok {
			e.size = len(text)
		}
	}
	out := make([]entry, 0, len(seen))
	for _, e := range seen {
		out = append(out, *e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name })
	return out, nil
}

// fileInfo is an fs.FileInfo for the interpreter's stat and glob.
type fileInfo struct {
	name string
	dir  bool
	size int
}

func (i fileInfo) Name() string { return i.name }
func (i fileInfo) Size() int64  { return int64(i.size) }
func (i fileInfo) Mode() fs.FileMode {
	if i.dir {
		return fs.ModeDir | 0o755
	}
	return 0o644
}
func (i fileInfo) ModTime() time.Time { return time.Time{} }
func (i fileInfo) IsDir() bool        { return i.dir }
func (i fileInfo) Sys() any           { return nil }

func notExist(op, p string) error { return &fs.PathError{Op: op, Path: p, Err: fs.ErrNotExist} }

// handlers are the interpreter's file handlers over the home.
func (f fileFS) handlers() []interp.RunnerOption {
	return []interp.RunnerOption{
		interp.StatHandler(func(ctx context.Context, name string, _ bool) (fs.FileInfo, error) {
			p := f.abs(interp.HandlerCtx(ctx).Dir, name)
			exists, dir, size, err := f.stat(p)
			if err != nil {
				return nil, &fs.PathError{Op: "stat", Path: name, Err: err}
			}
			if !exists {
				return nil, notExist("stat", name)
			}
			return fileInfo{name: path.Base(p), dir: dir, size: size}, nil
		}),
		interp.AccessHandler(func(ctx context.Context, p string, mode interp.AccessMode) error {
			exists, dir, _, err := f.stat(path.Clean(p))
			if err != nil {
				return err
			}
			if !exists {
				return notExist("access", p)
			}
			if mode&interp.AccessWrite != 0 && !f.writable(path.Clean(p)) {
				return &fs.PathError{Op: "access", Path: p, Err: fs.ErrPermission}
			}
			if mode&interp.AccessExec != 0 && !dir {
				return &fs.PathError{Op: "access", Path: p, Err: fs.ErrPermission}
			}
			return nil
		}),
		interp.ReadDirHandler2(func(ctx context.Context, name string) ([]fs.DirEntry, error) {
			p := f.abs(interp.HandlerCtx(ctx).Dir, name)
			entries, err := f.list(p)
			if err != nil {
				return nil, err
			}
			out := make([]fs.DirEntry, 0, len(entries))
			for _, e := range entries {
				out = append(out, fs.FileInfoToDirEntry(fileInfo{name: e.name, dir: e.dir, size: e.size}))
			}
			return out, nil
		}),
		interp.OpenHandler(func(ctx context.Context, name string, flag int, _ os.FileMode) (io.ReadWriteCloser, error) {
			if name == "/dev/null" {
				return devNull{}, nil
			}
			hc := interp.HandlerCtx(ctx)
			p := f.abs(hc.Dir, name)
			rw, err := f.open(p, flag)
			if of, ok := rw.(*openFile); ok && of.writing {
				// The interpreter drops a redirect's Close error: say it here.
				of.stderr = hc.Stderr
			}
			return rw, err
		}),
	}
}

type devNull struct{}

func (devNull) Read([]byte) (int, error)    { return 0, io.EOF }
func (devNull) Write(p []byte) (int, error) { return len(p), nil }
func (devNull) Close() error                { return nil }

// open opens a file of the home or a mount for a redirect: reading, or writing that
// lands on Close with a compare-and-swap against what the file held at open.
func (f fileFS) open(p string, flag int) (io.ReadWriteCloser, error) {
	text, ok, err := f.read(p)
	if err != nil {
		return nil, &fs.PathError{Op: "open", Path: f.show(p), Err: err}
	}
	if flag&(os.O_WRONLY|os.O_RDWR) == 0 {
		if !ok {
			if exists, dir, _, _ := f.stat(p); exists && dir {
				return nil, &fs.PathError{Op: "open", Path: f.show(p), Err: errors.New("is a directory")}
			}
			return nil, notExist("open", f.show(p))
		}
		return &openFile{r: strings.NewReader(text)}, nil
	}
	if !f.writable(p) {
		return nil, &fs.PathError{Op: "open", Path: p, Err: fs.ErrPermission}
	}
	if !ok && flag&os.O_CREATE == 0 {
		return nil, notExist("open", f.show(p))
	}
	of := &openFile{f: f, path: p, writing: true}
	if ok {
		of.expected = &text
		if flag&os.O_TRUNC == 0 {
			of.buf.WriteString(text)
		}
	}
	return of, nil
}

type openFile struct {
	r        *strings.Reader
	f        fileFS
	path     string
	writing  bool
	expected *string
	buf      bytes.Buffer
	stderr   io.Writer
}

func (o *openFile) Read(p []byte) (int, error) {
	if o.r == nil {
		return 0, io.EOF
	}
	return o.r.Read(p)
}

func (o *openFile) Write(p []byte) (int, error) {
	if !o.writing {
		return 0, errors.New("not open for writing")
	}
	return o.buf.Write(p)
}

func (o *openFile) Close() error {
	if !o.writing {
		return nil
	}
	o.writing = false
	err := o.f.write(o.path, o.buf.String(), o.expected)
	if err != nil && o.stderr != nil {
		fmt.Fprintf(o.stderr, "sh: %s: %v\n", o.f.show(o.path), err)
	}
	return err
}
