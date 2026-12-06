package shell

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

// flags splits leading -abc flags (until --) from the operands.
func flags(args []string, allowed string) (set map[rune]bool, rest []string, bad rune) {
	set = map[rune]bool{}
	for i, a := range args {
		if a == "--" {
			return set, args[i+1:], 0
		}
		if len(a) < 2 || a[0] != '-' {
			return set, args[i:], 0
		}
		for _, c := range a[1:] {
			if !strings.ContainsRune(allowed, c) {
				return set, nil, c
			}
			set[c] = true
		}
	}
	return set, nil, 0
}

func cmdHelp(_ context.Context, s *Shell, io *stdio, _ []string) int {
	io.printf("This computer's shell runs only the commands below, on the app's home\n")
	io.printf("(%s). Its syntax is POSIX sh: pipes, variables, quotes, && and ||.\n\n", s.host.Home())
	names := make([]string, 0, len(commands))
	for n, c := range commands {
		if c.help != "" {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	for _, n := range names {
		io.printf("  %-11s %s\n", n, commands[n].help)
	}
	io.printf("  %-11s %s\n", "cd, pwd", "change and print the folder")
	io.printf("  %-11s %s\n", "echo", "print its arguments")
	io.printf("  %-11s %s\n", "exit", "end this terminal")
	return 0
}

func cmdClear(_ context.Context, _ *Shell, io *stdio, _ []string) int {
	io.printf("\x1b[H\x1b[2J\x1b[3J")
	return 0
}

func cmdSh(_ context.Context, _ *Shell, io *stdio, _ []string) int {
	io.errorf("sh: this terminal already runs this computer's shell\n")
	return 2
}

func cmdLs(_ context.Context, s *Shell, io *stdio, args []string) int {
	set, paths, bad := flags(args, "al1")
	if bad != 0 {
		io.errorf("ls: invalid option -- '%c'\n", bad)
		return 2
	}
	if len(paths) == 0 {
		paths = []string{"."}
	}
	status := 0
	for i, a := range paths {
		p := s.fs.abs(io.dir, a)
		exists, dir, size, err := s.fs.stat(p)
		if err != nil {
			io.errorf("ls: cannot access '%s': %v\n", a, err)
			status = 2
			continue
		}
		if !exists {
			io.errorf("ls: cannot access '%s': No such file or directory\n", a)
			status = 2
			continue
		}
		if !dir {
			if set['l'] {
				io.printf("-rw-r--r-- %6d %s\n", size, a)
			} else {
				io.printf("%s\n", a)
			}
			continue
		}
		entries, err := s.fs.list(p)
		if err != nil {
			io.errorf("ls: %s: %v\n", a, err)
			status = 2
			continue
		}
		if len(paths) > 1 {
			if i > 0 {
				io.printf("\n")
			}
			io.printf("%s:\n", a)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.name, ".") && !set['a'] {
				continue
			}
			name := e.name
			if e.dir && io.terminal {
				name = "\x1b[1;34m" + name + "\x1b[0m"
			}
			if set['l'] {
				kind := "-rw-r--r--"
				if e.dir {
					kind = "drwxr-xr-x"
				}
				io.printf("%s %6d %s\n", kind, e.size, name)
			} else {
				io.printf("%s\n", name)
			}
		}
	}
	return status
}

func cmdCat(ctx context.Context, s *Shell, io2 *stdio, args []string) int {
	if len(args) == 0 {
		args = []string{"-"}
	}
	status := 0
	for _, a := range args {
		if a == "-" {
			if _, err := io.Copy(io2.out, readerCtx{ctx, io2.in}); err != nil && ctx.Err() == nil {
				io2.errorf("cat: %v\n", err)
				status = 1
			}
			continue
		}
		p := s.fs.abs(io2.dir, a)
		text, ok, err := s.fs.read(p)
		if err != nil {
			io2.errorf("cat: %s: %v\n", a, err)
			status = 1
			continue
		}
		if !ok {
			if exists, dir, _, err := s.fs.stat(p); err != nil {
				io2.errorf("cat: %s: %v\n", a, err)
			} else if exists && dir {
				io2.errorf("cat: %s: Is a directory\n", a)
			} else {
				io2.errorf("cat: %s: No such file or directory\n", a)
			}
			status = 1
			continue
		}
		io.WriteString(io2.out, text)
	}
	return status
}

// readerCtx stops reading once ctx ends (Ctrl+C).
type readerCtx struct {
	ctx context.Context
	r   io.Reader
}

func (r readerCtx) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, io.EOF
	}
	return r.r.Read(p)
}

// target is where cp and mv put a file: into a folder by its name.
func (s *Shell) target(dir, from, to string) string {
	p := s.fs.abs(dir, to)
	if exists, isDir, _, _ := s.fs.stat(p); exists && isDir {
		return p + "/" + baseName(from)
	}
	return p
}

func baseName(p string) string {
	p = strings.TrimRight(p, "/")
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[i+1:]
	}
	return p
}

func (s *Shell) copyFile(io *stdio, name string, args []string, remove bool) int {
	if len(args) != 2 {
		io.errorf("%s: give a file and where it goes\n", name)
		return 1
	}
	from := s.fs.abs(io.dir, args[0])
	if _, root := mountOf(from); remove && root && s.fs.inMnt(from) {
		io.errorf("%s: cannot move '%s': it is a folder picked in ChromeOS; umount forgets it\n", name, args[0])
		return 1
	}
	text, ok, err := s.fs.read(from)
	if err != nil {
		io.errorf("%s: cannot stat '%s': %v\n", name, args[0], err)
		return 1
	}
	if !ok {
		if exists, dir, _, err := s.fs.stat(from); err != nil {
			io.errorf("%s: cannot stat '%s': %v\n", name, args[0], err)
		} else if exists && dir {
			io.errorf("%s: -r not specified; omitting directory '%s'\n", name, args[0])
		} else {
			io.errorf("%s: cannot stat '%s': No such file or directory\n", name, args[0])
		}
		return 1
	}
	to := s.target(io.dir, args[0], args[1])
	if to == from {
		if remove {
			return 0
		}
		io.errorf("%s: '%s' and '%s' are the same file\n", name, args[0], args[1])
		return 1
	}
	if remove {
		// In one mount, ChromeOS moves the file itself.
		err := s.fs.rename(from, to)
		if err == nil {
			return 0
		}
		if !errors.Is(err, ErrCrossMount) {
			io.errorf("%s: cannot move '%s' to '%s': %v\n", name, args[0], s.fs.show(to), err)
			return 1
		}
	}
	now, had, err := s.fs.read(to)
	if err != nil {
		io.errorf("%s: %s: %v\n", name, args[1], err)
		return 1
	}
	var expected *string
	if had {
		expected = &now
	}
	if err := s.fs.write(to, text, expected); err != nil {
		io.errorf("%s: cannot create '%s': %v\n", name, s.fs.show(to), err)
		return 1
	}
	if remove {
		if err := s.fs.remove(from); err != nil {
			io.errorf("%s: cannot remove '%s': %v\n", name, args[0], err)
			return 1
		}
	}
	return 0
}

func cmdCp(_ context.Context, s *Shell, io *stdio, args []string) int {
	return s.copyFile(io, "cp", args, false)
}

func cmdMv(_ context.Context, s *Shell, io *stdio, args []string) int {
	return s.copyFile(io, "mv", args, true)
}

func cmdRm(_ context.Context, s *Shell, io *stdio, args []string) int {
	set, paths, bad := flags(args, "rRf")
	if bad != 0 {
		io.errorf("rm: invalid option -- '%c'\n", bad)
		return 1
	}
	if len(paths) == 0 {
		if set['f'] {
			return 0
		}
		io.errorf("rm: missing operand\n")
		return 1
	}
	status := 0
	for _, a := range paths {
		p := s.fs.abs(io.dir, a)
		exists, dir, _, err := s.fs.stat(p)
		if err != nil {
			io.errorf("rm: cannot remove '%s': %v\n", a, err)
			status = 1
			continue
		}
		if !exists {
			if !set['f'] {
				io.errorf("rm: cannot remove '%s': No such file or directory\n", a)
				status = 1
			}
			continue
		}
		if _, root := mountOf(p); s.fs.inMnt(p) && (root || p == MountRoot) {
			io.errorf("rm: refusing to remove '%s': it is a folder picked in ChromeOS; umount forgets it\n", a)
			status = 1
			continue
		}
		if !dir {
			if err := s.fs.remove(p); err != nil {
				io.errorf("rm: cannot remove '%s': %v\n", a, err)
				status = 1
			}
			continue
		}
		if !set['r'] && !set['R'] {
			io.errorf("rm: cannot remove '%s': Is a directory\n", a)
			status = 1
			continue
		}
		if !s.fs.writable(p) || p == s.host.Home() {
			io.errorf("rm: refusing to remove '%s'\n", a)
			status = 1
			continue
		}
		if err := s.fs.removeTree(p); err != nil {
			io.errorf("rm: cannot remove '%s': %v\n", a, err)
			status = 1
		}
	}
	return status
}

func cmdMkdir(_ context.Context, s *Shell, io *stdio, args []string) int {
	set, paths, bad := flags(args, "p")
	if bad != 0 {
		io.errorf("mkdir: invalid option -- '%c'\n", bad)
		return 1
	}
	if len(paths) == 0 {
		io.errorf("mkdir: missing operand\n")
		return 1
	}
	status := 0
	for _, a := range paths {
		p := s.fs.abs(io.dir, a)
		exists, _, _, err := s.fs.stat(p)
		if err != nil {
			io.errorf("mkdir: cannot create directory '%s': %v\n", a, err)
			status = 1
			continue
		}
		if exists {
			if !set['p'] {
				io.errorf("mkdir: cannot create directory '%s': File exists\n", a)
				status = 1
			}
			continue
		}
		if set['p'] && s.fs.inMnt(p) {
			// A mount's folders are real ones: each that is missing is made.
			if err := s.fs.mkdirAll(p); err != nil {
				io.errorf("mkdir: cannot create directory '%s': %v\n", a, err)
				status = 1
			}
			continue
		}
		if parent, _, _, _ := s.fs.stat(p[:strings.LastIndex(p, "/")]); !parent && !set['p'] {
			io.errorf("mkdir: cannot create directory '%s': No such file or directory\n", a)
			status = 1
			continue
		}
		if err := s.fs.mkdir(p); err != nil {
			io.errorf("mkdir: cannot create directory '%s': %v\n", a, err)
			status = 1
		}
	}
	return status
}

func cmdTouch(_ context.Context, s *Shell, io *stdio, args []string) int {
	if len(args) == 0 {
		io.errorf("touch: missing file operand\n")
		return 1
	}
	status := 0
	for _, a := range args {
		p := s.fs.abs(io.dir, a)
		exists, _, _, err := s.fs.stat(p)
		if err != nil {
			io.errorf("touch: cannot touch '%s': %v\n", a, err)
			status = 1
			continue
		}
		if exists {
			continue
		}
		if err := s.fs.write(p, "", nil); err != nil {
			io.errorf("touch: cannot touch '%s': %v\n", a, err)
			status = 1
		}
	}
	return status
}

// cmdKeygen is the part of ssh-keygen the app's keys need: -l (a key's
// fingerprint, from a public key, authorized_keys or known_hosts file) and
// -y (the device key's public line, as `ssh-keygen -y -f ~/.ssh/id_ed25519`).
func cmdKeygen(_ context.Context, s *Shell, io *stdio, args []string) int {
	var list, public bool
	file := ""
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "-f" && i+1 < len(args):
			file = args[i+1]
			i++
		case strings.HasPrefix(a, "-") && len(a) > 1:
		chars:
			for j, c := range a[1:] {
				switch c {
				case 'l':
					list = true
				case 'y':
					public = true
				case 'f':
					if rest := a[j+2:]; rest != "" {
						file = rest
					} else if i+1 < len(args) {
						file = args[i+1]
						i++
					}
					break chars
				default:
					io.errorf("ssh-keygen: only -l -f file and -y work here\n")
					return 1
				}
			}
		default:
			io.errorf("ssh-keygen: only -l -f file and -y work here\n")
			return 1
		}
	}
	line, fp := s.host.DeviceKey()
	device := s.host.Home() + "/.ssh/id_ed25519"
	if public {
		if file != "" && s.fs.abs(io.dir, file) != device {
			io.errorf("ssh-keygen: the app holds only its own key, ~/.ssh/id_ed25519\n")
			return 1
		}
		io.printf("%s\n", line)
		return 0
	}
	if !list {
		io.errorf("usage: ssh-keygen -lf file, or ssh-keygen -y [-f ~/.ssh/id_ed25519]\n")
		return 1
	}
	if file == "" {
		file = "~/.ssh/id_ed25519.pub"
	}
	p := s.fs.abs(io.dir, file)
	if p == device {
		p += ".pub"
	}
	text, ok, err := s.fs.read(p)
	if err != nil || !ok {
		io.errorf("ssh-keygen: %s: No such file or directory\n", file)
		return 1
	}
	printed := 0
	for _, l := range strings.Split(text, "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		if k, comment, _, _, err := ssh.ParseAuthorizedKey([]byte(l)); err == nil {
			io.printf("%s\n", keyLine(k, comment))
			printed++
			continue
		}
		if _, hosts, k, comment, _, err := ssh.ParseKnownHosts([]byte(l)); err == nil {
			name := strings.Join(hosts, ",")
			if comment != "" {
				name += " " + comment
			}
			io.printf("%s\n", keyLine(k, name))
			printed++
		}
	}
	if printed == 0 {
		io.errorf("%s is not a public key file.\n", file)
		return 255
	}
	_ = fp
	return 0
}

// keyLine is a key as ssh-keygen -l prints it: bits, fingerprint, comment, type.
func keyLine(k ssh.PublicKey, comment string) string {
	if comment == "" {
		comment = "no comment"
	}
	bits := 256
	kind := strings.ToUpper(strings.TrimPrefix(k.Type(), "ssh-"))
	switch {
	case strings.HasPrefix(k.Type(), "ecdsa-sha2-nistp"):
		fmt.Sscanf(strings.TrimPrefix(k.Type(), "ecdsa-sha2-nistp"), "%d", &bits)
		kind = "ECDSA"
	case k.Type() == ssh.KeyAlgoRSA:
		if ck, ok := k.(ssh.CryptoPublicKey); ok {
			if r, ok := ck.CryptoPublicKey().(interface{ Size() int }); ok {
				bits = r.Size() * 8
			}
		}
		kind = "RSA"
	}
	return fmt.Sprintf("%d %s %s (%s)", bits, sshlink.Fingerprint(k), comment, kind)
}
