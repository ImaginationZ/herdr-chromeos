package shell

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"sort"
	"strings"
	"sync"

	"golang.org/x/term"
	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

// Name is the shell's program name, as a terminal's argv shows it.
const Name = "sh"

// command is one of the shell's own programs. It returns its exit status.
type command struct {
	run  func(ctx context.Context, s *Shell, io *stdio, args []string) int
	help string
}

// stdio is what a command reads and writes.
type stdio struct {
	in       io.Reader
	out, err io.Writer
	dir      string
	// terminal: stdout is the terminal itself, so a command may take it
	// over (ssh's PTY, the editor).
	terminal bool
}

func (s *stdio) printf(format string, a ...any) { fmt.Fprintf(s.out, format, a...) }
func (s *stdio) errorf(format string, a ...any) { fmt.Fprintf(s.err, format, a...) }

// commands are the shell's programs by name: the ones every build has, and
// the components' (tailscale, wg-quick and wg; later xray), each in builds with it.
var commands map[string]command

// components are the commands of the components this build has, each added
// by its own file under its build tag (scripts/variants.mjs).
var components = map[string]command{}

func component(name string, c command) bool {
	components[name] = c
	return true
}

func init() {
	commands = map[string]command{
		"help":        {cmdHelp, "the commands here"},
		"clear":       {cmdClear, "clear the screen"},
		"ls":          {cmdLs, "list files: ls [-a] [-l] [path...]"},
		"cat":         {cmdCat, "print files: cat [file...]"},
		"cp":          {cmdCp, "copy a file: cp from to"},
		"mv":          {cmdMv, "move a file: mv from to"},
		"rm":          {cmdRm, "remove files: rm [-r] [-f] path..."},
		"mkdir":       {cmdMkdir, "make folders: mkdir [-p] path..."},
		"touch":       {cmdTouch, "make empty files: touch file..."},
		"edit":        {cmdEdit, "edit a text file: edit file (also nano)"},
		"nano":        {cmdEdit, ""},
		"ssh":         {cmdSsh, "log in to a machine: ssh [-p port] [-l user] [user@]host [command...]"},
		"ssh-copy-id": {cmdSshCopyID, "add this app's key to a machine's authorized_keys: ssh-copy-id [-p port] [user@]host"},
		"ssh-keygen":  {cmdKeygen, "a key's fingerprint: ssh-keygen -lf file; the device key's line: ssh-keygen -y"},
		"hc":          {cmdHc, "the in-app core: hc machine add|login|ls|rm|rename|update, hc label, hc ls"},
		"nc":          {cmdNc, "connect stdin and stdout to a machine, as a ProxyCommand's nc: nc [-X 5|connect -x 127.0.0.1:PORT] host port"},
	}
	for name, c := range components {
		commands[name] = c
	}
}

// Helpers are the commands the in-app Linux runs here through its helper
// (docs/in-app-linux.md, *Helpers*): hc, nc and this build's components'.
func Helpers() []string {
	names := []string{"hc", "nc"}
	for name := range components {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Program reports whether name is one of the shell's programs (or the shell).
func Program(name string) bool {
	_, ok := commands[name]
	return ok || name == Name || name == "/bin/sh"
}

// Shell is one terminal's shell.
type Shell struct {
	host Host
	tty  *TTY
	fs   fileFS

	mu      sync.Mutex
	history *history
	runner  *interp.Runner
}

// New is a shell on tty, reaching the world through host.
func New(host Host, tty *TTY) *Shell {
	return &Shell{host: host, tty: tty, fs: fileFS{host}, history: &history{}}
}

// Run runs argv as a terminal would start it and returns the exit status:
// no argv or `sh` alone is the interactive shell, `sh -c line` runs line,
// and one of the shell's programs runs that program.
func (s *Shell) Run(ctx context.Context, argv []string, env map[string]string, cwd string) int {
	return s.RunWith(ctx, argv, env, cwd, Stdio{})
}

// Stdio is where a run's streams go when not all of them are the
// terminal, as for a helper in the in-app Linux in a pipe: In nil reads
// the terminal; Out or Err nil writes to it. A stream that is another
// terminal (a helper's stderr) is Terminal(w).
type Stdio struct {
	In       io.Reader
	Out, Err io.Writer
}

// Terminal is w as a terminal's output: \n written as \r\n.
func Terminal(w io.Writer) io.Writer { return crlf{w} }

// RunWith is Run with the streams of std.
func (s *Shell) RunWith(ctx context.Context, argv []string, env map[string]string, cwd string, std Stdio) int {
	out, errs := io.Writer(crlf{s.tty}), io.Writer(crlf{s.tty})
	if std.Out != nil {
		out = std.Out
	}
	if std.Err != nil {
		errs = std.Err
	}
	r, err := s.newRunner(env, cwd, std.In, out, errs, true)
	if err != nil {
		fmt.Fprintf(errs, "sh: %v\n", err)
		return 1
	}
	s.runner = r
	switch {
	case len(argv) == 0 || (len(argv) == 1 && (argv[0] == Name || argv[0] == "/bin/sh")) || (len(argv) == 2 && argv[1] == "-l"):
		return s.interactive(ctx)
	case (argv[0] == Name || argv[0] == "/bin/sh") && len(argv) >= 3 && argv[1] == "-c":
		return s.line(ctx, argv[2])
	default:
		quoted := make([]string, len(argv))
		for i, a := range argv {
			q, err := syntax.Quote(a, syntax.LangPOSIX)
			if err != nil {
				q = a
			}
			quoted[i] = q
		}
		return s.line(ctx, strings.Join(quoted, " "))
	}
}

func (s *Shell) newRunner(env map[string]string, cwd string, stdin io.Reader, stdout, stderr io.Writer, interactive bool) (*interp.Runner, error) {
	home := s.host.Home()
	vars := map[string]string{
		"HOME": home, "USER": "herdr-chromeos", "SHELL": "/bin/sh", "PATH": "/bin",
		"TERM": "xterm-256color", "COLORTERM": "truecolor", "PS1": "\\w $ ",
	}
	for k, v := range env {
		vars[k] = v
	}
	dir := home
	if cwd != "" {
		if p := s.fs.abs(home, cwd); p != "" {
			if exists, isDir, _, _ := s.fs.stat(p); exists && isDir {
				dir = p
			}
		}
	}
	vars["PWD"] = dir
	list := make([]string, 0, len(vars))
	for k, v := range vars {
		list = append(list, k+"="+v)
	}
	sort.Strings(list)
	opts := []interp.RunnerOption{
		interp.Env(expand.ListEnviron(list...)),
		func(r *interp.Runner) error { r.Dir = dir; return nil },
		// No stdin of the interpreter's own: natively it would copy the
		// terminal's input away from the prompt. A command reading the
		// terminal gets a cooked reader (exec).
		interp.StdIO(stdin, stdout, stderr),
		interp.Interactive(interactive),
		// The interpreter's own `help` lists its builtins: this shell's lists its commands.
		interp.CallHandler(func(_ context.Context, args []string) ([]string, error) {
			if args[0] == "help" {
				args = append([]string{ours + "help"}, args[1:]...)
			}
			return args, nil
		}),
		interp.ExecHandlers(func(interp.ExecHandlerFunc) interp.ExecHandlerFunc { return s.exec }),
	}
	opts = append(opts, s.fs.handlers()...)
	return interp.New(opts...)
}

// ours marks a command name the interpreter has a builtin for, where this
// shell's command runs instead (CallHandler): a NUL no typed name holds.
const ours = "\x00"

// exec runs one simple command that is not a builtin of the interpreter.
func (s *Shell) exec(ctx context.Context, args []string) error {
	args[0] = strings.TrimPrefix(args[0], ours)
	hc := interp.HandlerCtx(ctx)
	c, ok := commands[args[0]]
	if !ok {
		if args[0] == Name || args[0] == "/bin/sh" {
			c = command{run: cmdSh}
		} else {
			fmt.Fprintf(hc.Stderr, "sh: %s: command not found\n", args[0])
			return interp.NewExitStatus(127)
		}
	}
	in := hc.Stdin
	if in == nil {
		in = &cooked{ctx: ctx, tty: s.tty, echo: true}
	}
	io := &stdio{in: in, out: hc.Stdout, err: hc.Stderr, dir: hc.Dir}
	_, io.terminal = hc.Stdout.(crlf)
	if status := c.run(ctx, s, io, args[1:]); status != 0 {
		return interp.NewExitStatus(uint8(status))
	}
	return nil
}

// line runs one line of shell, Ctrl+C interrupting it.
func (s *Shell) line(ctx context.Context, line string) int {
	file, err := syntax.NewParser().Parse(strings.NewReader(line), "")
	if err != nil {
		fmt.Fprintf(crlf{s.tty}, "sh: %v\n", err)
		return 2
	}
	run, cancel := context.WithCancel(ctx)
	defer cancel()
	s.tty.setMode(modeCooked, cancel)
	defer s.tty.setMode(modeLine, nil)
	err = s.runner.Run(run, file)
	if run.Err() != nil && ctx.Err() == nil {
		// Interrupted: as a shell's ^C, a fresh line after it.
		fmt.Fprint(s.tty, "\r\n")
		return 130
	}
	if status, ok := interp.IsExitStatus(err); ok {
		return int(status)
	}
	if err != nil {
		fmt.Fprintf(crlf{s.tty}, "sh: %v\n", err)
		return 1
	}
	return 0
}

// The prompt: the folder, then $.
func (s *Shell) prompt() string {
	return "\x1b[1;34m" + s.fs.show(s.runner.Dir) + "\x1b[0m $ "
}

// interactive reads lines with golang.org/x/term's line editor and history
// until `exit` or Ctrl+D.
func (s *Shell) interactive(ctx context.Context) int {
	fmt.Fprint(s.tty, "This computer's shell in Herdr for ChromeOS. Type help for its commands.\r\n")
	status := 0
	rw := struct {
		io.Reader
		io.Writer
	}{readerFunc(func(p []byte) (int, error) { return s.tty.ReadContext(ctx, p) }), s.tty}
	for {
		if ctx.Err() != nil {
			return status
		}
		s.tty.setMode(modeLine, nil)
		// The folder, as OSC 7 says it, for the in-app core's record of the
		// terminal (its foreground cwd), which Files follows.
		fmt.Fprint(s.tty, osc7(s.runner.Dir))
		t := term.NewTerminal(rw, s.prompt())
		t.History = s.history
		cols, rows := s.tty.Size()
		t.SetSize(cols, rows)
		stop := s.tty.OnResize(func(c, r int) { t.SetSize(c, r) })
		line, err := t.ReadLine()
		stop()
		if errors.Is(err, io.EOF) {
			if s.tty.takeIntr() {
				fmt.Fprint(s.tty, "^C\r\n")
				continue
			}
			fmt.Fprint(s.tty, "\r\n")
			return status
		}
		if err != nil && !errors.Is(err, term.ErrPasteIndicator) {
			return status
		}
		if strings.TrimSpace(line) == "" {
			continue
		}
		status = s.line(ctx, line)
		if s.runner.Exited() {
			return status
		}
	}
}

// osc7 is OSC 7 for dir: file://herdr-chromeos/dir, the path's bytes
// percent-encoded where a URL needs it.
func osc7(dir string) string {
	return "\x1b]7;" + (&url.URL{Scheme: "file", Host: "herdr-chromeos", Path: dir}).String() + "\x1b\\"
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// history is the line editor's history: the last 500 lines, newest first.
type history struct {
	mu    sync.Mutex
	lines []string
}

func (h *history) Add(line string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.lines) > 0 && h.lines[0] == line {
		return
	}
	h.lines = append([]string{line}, h.lines...)
	if len(h.lines) > 500 {
		h.lines = h.lines[:500]
	}
}

func (h *history) Len() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.lines)
}

func (h *history) At(i int) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.lines[i]
}
