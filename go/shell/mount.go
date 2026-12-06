package shell

import (
	"context"
	"errors"
	"path"

	"mvdan.cc/sh/v3/syntax"
)

// mount and umount are how the person picks and forgets ChromeOS's folders
// (PLAN.md, *After M5: ChromeOS's own files in This computer*;
// docs/herdr-parity.md, deviation 9): `mount /mnt/NAME` opens ChromeOS's
// folder picker and mounts the folder chosen there at /mnt/NAME; for a
// mount there already, it asks Chrome for its permission again. `mount`
// alone lists them, as mount(8) does. `umount /mnt/NAME` forgets one; the
// folder stays in ChromeOS's files.

// mountName is the mount an operand names: NAME or /mnt/NAME.
func (s *Shell) mountName(arg string) (string, bool) {
	p := s.fs.abs(MountRoot, arg)
	if path.Dir(p) != MountRoot || p == MountRoot {
		return "", false
	}
	return path.Base(p), true
}

func quoted(p string) string {
	q, err := syntax.Quote(p, syntax.LangPOSIX)
	if err != nil {
		return p
	}
	return q
}

// describeMount is a mount as `mount` lists it: what, where, and how it stands.
func describeMount(m Mount) string {
	at := MountRoot + "/" + m.Name
	kind := "file"
	if m.Dir {
		kind = "folder"
	}
	state := "rw"
	switch m.Access {
	case "prompt":
		state = "Chrome asks again: type mount " + quoted(at)
	case "denied":
		state = ErrRevoked.Error() + ": type mount " + quoted(at)
	case "gone":
		state = ErrGone.Error() + ": type umount " + quoted(at)
	}
	return m.Label + " on " + at + " (ChromeOS " + kind + ", " + state + ")"
}

func cmdMount(_ context.Context, s *Shell, io *stdio, args []string) int {
	m := s.host.Mounts()
	if m == nil {
		io.errorf("mount: this computer has no folders to pick here\n")
		return 1
	}
	if len(args) == 0 {
		list, err := m.List()
		if err != nil {
			io.errorf("mount: %v\n", err)
			return 1
		}
		for _, one := range list {
			io.printf("%s\n", describeMount(one))
		}
		if len(list) == 0 && io.terminal {
			io.printf("No folders picked yet. mount /mnt/NAME picks a folder in ChromeOS's files and mounts it there.\n")
		}
		return 0
	}
	if len(args) != 1 || (len(args[0]) > 1 && args[0][0] == '-') {
		io.errorf("usage: mount [/mnt/NAME]\n")
		return 1
	}
	name, ok := s.mountName(args[0])
	if !ok {
		io.errorf("mount: %s: a folder picked in ChromeOS goes in %s: mount %s/NAME\n", args[0], MountRoot, MountRoot)
		return 1
	}
	list, err := m.List()
	if err != nil {
		io.errorf("mount: %v\n", err)
		return 1
	}
	var got Mount
	at := MountRoot + "/" + name
	for _, one := range list {
		if one.Name == name {
			got, err = m.Allow(name)
			if err != nil {
				io.errorf("mount: %s: %v\n", at, mountErr(at, err))
				return 1
			}
			io.printf("%s\n", describeMount(got))
			return 0
		}
	}
	got, err = m.Pick(name)
	if errors.Is(err, ErrCancelled) {
		io.errorf("mount: %s: %v\n", at, err)
		return 1
	}
	if err != nil {
		io.errorf("mount: %s: %v\n", at, err)
		return 1
	}
	io.printf("%s\n", describeMount(got))
	return 0
}

func cmdUmount(_ context.Context, s *Shell, io *stdio, args []string) int {
	m := s.host.Mounts()
	if m == nil || len(args) == 0 {
		io.errorf("usage: umount /mnt/NAME\n")
		return 1
	}
	status := 0
	for _, a := range args {
		name, ok := s.mountName(a)
		if !ok {
			io.errorf("umount: %s: not a folder picked in ChromeOS\n", a)
			status = 1
			continue
		}
		if err := m.Unmount(name); err != nil {
			io.errorf("umount: %s: %v\n", a, err)
			status = 1
		}
	}
	return status
}
