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
)

// The shell's files are the app's home and nothing else: a tree of text
// files in the app's storage, its folders implied by the files in them.
// `/` and `/home` exist so that `cd /` and `ls /home` mean what they do on
// a laptop; nothing else lives outside the home.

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

// read reads a file of the home: ok is false when there is none (or it is a folder).
func (f fileFS) read(p string) (text string, ok bool, err error) {
	return f.host.ReadFile(p)
}

// write writes a file of the home if it still holds expected (nil: if there is none).
func (f fileFS) write(p, text string, expected *string) error {
	return f.host.WriteFile(p, text, expected)
}

// remove removes a file, or an empty folder the shell made.
func (f fileFS) remove(p string) error { return f.host.Remove(p) }

// removeTree removes a folder and everything in it.
func (f fileFS) removeTree(p string) error {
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

func (f fileFS) mkdir(p string) error { return f.host.Mkdir(p) }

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
	if !f.inHome(p) {
		if p == "/" || strings.HasPrefix(home, p+"/") {
			next := strings.SplitN(strings.TrimPrefix(home, strings.TrimSuffix(p, "/")+"/"), "/", 2)[0]
			return []entry{{name: next, dir: true}}, nil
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
			if mode&interp.AccessWrite != 0 && !f.inHome(path.Clean(p)) {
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

// open opens a file of the home for a redirect: reading, or writing that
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
	if !f.inHome(p) {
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
