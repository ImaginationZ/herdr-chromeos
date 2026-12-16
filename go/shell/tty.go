package shell

import (
	"context"
	"io"
	"sync"
)

// The ways the shell takes what is typed, as a terminal's line discipline
// would give it to the program in front.
const (
	modeLine   = iota // the prompt's line editor (golang.org/x/term) reads every byte
	modeCooked        // a command runs: Ctrl+C interrupts it, its stdin is read by lines with echo
	modeRaw           // ssh or the editor reads every byte, Ctrl+C included
)

// TTY is the terminal the shell runs in: bytes typed come in with Input,
// output goes to out as it is, and the size comes with Resize. Reads block
// a goroutine, never the caller of Input.
type TTY struct {
	out io.Writer

	mu      sync.Mutex
	cond    *sync.Cond
	buf     []byte
	closed  bool
	mode    int
	intr    func()
	sawIntr bool
	cols    int
	rows    int
	resize  []func(cols, rows int)
	// wait, when set, is told when a reader starts waiting for input (true)
	// and when it has some (false): a helper in the in-app Linux passes
	// what is typed only then, so type-ahead stays with bash (OnWait).
	wait func(waiting bool)
}

// NewTTY is a terminal of cols × rows that writes to out.
func NewTTY(out io.Writer, cols, rows int) *TTY {
	t := &TTY{out: out, cols: cols, rows: rows}
	t.cond = sync.NewCond(&t.mu)
	return t
}

// Input is what the person typed (or pasted).
func (t *TTY) Input(b []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	for _, c := range b {
		if c == 0x03 {
			t.sawIntr = true
			if t.mode == modeCooked {
				// The line discipline's VINTR: the byte goes nowhere, the command is interrupted.
				if t.intr != nil {
					go t.intr()
				}
				t.buf = t.buf[:0]
				continue
			}
		}
		t.buf = append(t.buf, c)
	}
	t.cond.Broadcast()
}

// Resize is the terminal's new size.
func (t *TTY) Resize(cols, rows int) {
	if cols <= 0 || rows <= 0 {
		return
	}
	t.mu.Lock()
	t.cols, t.rows = cols, rows
	hooks := append([]func(int, int){}, t.resize...)
	t.mu.Unlock()
	for _, f := range hooks {
		f(cols, rows)
	}
}

// Size is the terminal's size now.
func (t *TTY) Size() (cols, rows int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.cols, t.rows
}

// OnResize calls f on each resize until the returned function is called.
func (t *TTY) OnResize(f func(cols, rows int)) (stop func()) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.resize = append(t.resize, f)
	i := len(t.resize) - 1
	return func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if i < len(t.resize) {
			t.resize[i] = func(int, int) {}
		}
	}
}

// Close ends the terminal: reads return io.EOF.
func (t *TTY) Close() {
	t.mu.Lock()
	t.closed = true
	t.cond.Broadcast()
	t.mu.Unlock()
}

func (t *TTY) setMode(mode int, intr func()) {
	t.mu.Lock()
	t.mode, t.intr = mode, intr
	t.sawIntr = false
	t.mu.Unlock()
}

// enterRaw gives every byte typed to the caller until the returned
// function puts the mode before back.
func (t *TTY) enterRaw() (restore func()) {
	t.mu.Lock()
	mode, intr := t.mode, t.intr
	t.mode, t.intr = modeRaw, nil
	t.mu.Unlock()
	return func() {
		t.mu.Lock()
		t.mode, t.intr = mode, intr
		t.mu.Unlock()
	}
}

// takeIntr reports whether Ctrl+C was typed since the last call.
func (t *TTY) takeIntr() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := t.sawIntr
	t.sawIntr = false
	return s
}

// Read reads what was typed, blocking until there is some.
func (t *TTY) Read(p []byte) (int, error) { return t.ReadContext(context.Background(), p) }

// ReadContext is Read, given up when ctx ends.
func (t *TTY) ReadContext(ctx context.Context, p []byte) (n int, err error) {
	if ctx.Done() != nil {
		stop := context.AfterFunc(ctx, func() {
			t.mu.Lock()
			t.cond.Broadcast()
			t.mu.Unlock()
		})
		defer stop()
	}
	t.mu.Lock()
	var waited func(bool)
	defer func() {
		t.mu.Unlock()
		if waited != nil {
			waited(false)
		}
	}()
	for len(t.buf) == 0 {
		if t.closed {
			return 0, io.EOF
		}
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if waited == nil && t.wait != nil {
			// Said outside the lock: what it calls may type at once.
			waited = t.wait
			t.mu.Unlock()
			waited(true)
			t.mu.Lock()
			continue
		}
		t.cond.Wait()
	}
	n = copy(p, t.buf)
	t.buf = t.buf[n:]
	return n, nil
}

// OnWait sets f to be told when a reader waits for input and when it has
// some; nil for none.
func (t *TTY) OnWait(f func(waiting bool)) {
	t.mu.Lock()
	t.wait = f
	t.mu.Unlock()
}

// unread puts bytes read too far back in front of what is still to read.
func (t *TTY) unread(b []byte) {
	if len(b) == 0 {
		return
	}
	t.mu.Lock()
	t.buf = append(append([]byte{}, b...), t.buf...)
	t.cond.Broadcast()
	t.mu.Unlock()
}

// Write writes to the terminal as it is.
func (t *TTY) Write(p []byte) (int, error) { return t.out.Write(p) }

// crlf writes \n as \r\n, as a terminal's ONLCR does for a program's output.
type crlf struct{ w io.Writer }

func (c crlf) Write(p []byte) (int, error) {
	out := make([]byte, 0, len(p)+8)
	for i, b := range p {
		if b == '\n' && (i == 0 || p[i-1] != '\r') {
			out = append(out, '\r')
		}
		out = append(out, b)
	}
	if _, err := c.w.Write(out); err != nil {
		return 0, err
	}
	return len(p), nil
}

// cooked is a command's stdin: lines typed with echo, Backspace and Ctrl+U,
// Ctrl+D for the end, as a terminal's canonical mode gives them.
type cooked struct {
	ctx  context.Context
	tty  *TTY
	echo bool
	line []byte
	out  []byte
	eof  bool
}

func (c *cooked) Read(p []byte) (int, error) {
	for len(c.out) == 0 {
		if c.eof {
			c.eof = false
			return 0, io.EOF
		}
		var b [256]byte
		n, err := c.tty.ReadContext(c.ctx, b[:])
		if err != nil {
			return 0, err
		}
		for i, ch := range b[:n] {
			if c.take(ch) {
				// A line (or the end) is ready: what was typed after it is the next reader's.
				c.tty.unread(b[i+1 : n])
				break
			}
		}
	}
	n := copy(p, c.out)
	c.out = c.out[n:]
	return n, nil
}

// take handles one byte typed; true when a line or the end is ready.
func (c *cooked) take(ch byte) bool {
	switch ch {
	case '\r', '\n':
		c.line = append(c.line, '\n')
		c.out = append(c.out, c.line...)
		c.line = c.line[:0]
		c.write("\r\n")
		return true
	case 0x04: // Ctrl+D
		if len(c.line) == 0 {
			c.eof = true
		} else {
			c.out = append(c.out, c.line...)
			c.line = c.line[:0]
		}
		return true
	case 0x7f, 0x08:
		if len(c.line) > 0 {
			// One character back: a UTF-8 sequence goes whole.
			i := len(c.line) - 1
			for i > 0 && c.line[i]&0xc0 == 0x80 {
				i--
			}
			c.line = c.line[:i]
			c.write("\b \b")
		}
	case 0x15: // Ctrl+U
		for range []rune(string(c.line)) {
			c.write("\b \b")
		}
		c.line = c.line[:0]
	case 0x1b:
		// Keys such as arrows mean nothing to a line being read.
	default:
		if ch < 0x20 && ch != '\t' {
			return false
		}
		c.line = append(c.line, ch)
		if c.echo {
			c.tty.Write([]byte{ch})
		}
	}
	return false
}

func (c *cooked) write(s string) {
	if c.echo || s == "\r\n" {
		c.tty.Write([]byte(s))
	}
}

// readLine reads one line typed at the terminal, with or without echo
// (a password), for a question the shell or ssh asks.
func readLine(ctx context.Context, tty *TTY, echo bool) (string, error) {
	c := &cooked{ctx: ctx, tty: tty, echo: echo}
	var line []byte
	var b [1]byte
	for {
		n, err := c.Read(b[:])
		if n == 1 {
			if b[0] == '\n' {
				return string(line), nil
			}
			line = append(line, b[0])
		}
		if err != nil {
			if err == io.EOF && len(line) == 0 {
				return "", io.EOF
			}
			return string(line), err
		}
	}
}
