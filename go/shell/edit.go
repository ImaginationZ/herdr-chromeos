package shell

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"
)

// cmdEdit is a small editor in the manner of nano, for the text files of
// the app's home (~/.ssh/config above all). micro, the editor first tried,
// does not build for js/wasm: its tcell fork has no terminal of its own to
// drive, and its code is internal to its module. The editor saves with a
// compare-and-swap against the text it opened, as Settings does.
func cmdEdit(ctx context.Context, s *Shell, sio *stdio, args []string) int {
	if len(args) != 1 {
		sio.errorf("usage: edit file\n")
		return 1
	}
	if !sio.terminal {
		sio.errorf("edit: not a terminal\n")
		return 1
	}
	p := s.fs.abs(sio.dir, args[0])
	if exists, dir, _, _ := s.fs.stat(p); exists && dir {
		sio.errorf("edit: %s: Is a directory\n", args[0])
		return 1
	}
	text, ok, err := s.host.ReadFile(p)
	if err != nil {
		sio.errorf("edit: %s: %v\n", args[0], err)
		return 1
	}
	e := &editor{s: s, path: p, shown: s.fs.show(p)}
	if ok {
		e.expected = &text
	}
	e.lines = splitLines(text)
	defer s.tty.enterRaw()()
	stop := s.tty.OnResize(func(int, int) { e.draw() })
	defer stop()
	s.tty.Write([]byte("\x1b[?1049h"))
	defer s.tty.Write([]byte("\x1b[?1049l"))
	if !ok {
		e.message = "New file"
	}
	e.run(ctx)
	return 0
}

func splitLines(text string) [][]rune {
	text = strings.TrimSuffix(text, "\n")
	var out [][]rune
	for _, l := range strings.Split(text, "\n") {
		out = append(out, []rune(strings.TrimSuffix(l, "\r")))
	}
	return out
}

type editor struct {
	s        *Shell
	path     string
	shown    string
	expected *string
	lines    [][]rune
	row, col int // the cursor, in runes
	top      int // first line on the screen
	left     int // first column on the screen
	modified bool
	message  string
	cut      []rune
	// asking: a yes/no question at the bottom (leaving with changes).
	asking bool
}

const tabWidth = 8

// width is where rune i of a line starts on the screen.
func width(line []rune, i int) int {
	w := 0
	for _, r := range line[:i] {
		if r == '\t' {
			w += tabWidth - w%tabWidth
		} else {
			w++
		}
	}
	return w
}

func (e *editor) run(ctx context.Context) {
	e.draw()
	var buf [256]byte
	var pending []byte
	for {
		n, err := e.s.tty.ReadContext(ctx, buf[:])
		if err != nil {
			return
		}
		pending = append(pending, buf[:n]...)
		for len(pending) > 0 {
			k, used := nextKey(pending)
			if used == 0 {
				break
			}
			pending = pending[used:]
			if e.key(k) {
				return
			}
		}
		e.draw()
	}
}

// nextKey reads one key from b: a byte, a UTF-8 character or an escape
// sequence; used 0 when b ends inside one.
func nextKey(b []byte) (string, int) {
	if b[0] != 0x1b {
		if b[0] < 0x80 {
			return string(b[:1]), 1
		}
		if !utf8.FullRune(b) {
			return "", 0
		}
		_, n := utf8.DecodeRune(b)
		return string(b[:n]), n
	}
	if len(b) == 1 {
		return "\x1b", 1
	}
	if b[1] != '[' && b[1] != 'O' {
		return string(b[:2]), 2
	}
	for i := 2; i < len(b); i++ {
		if b[i] >= 0x40 && b[i] <= 0x7e {
			return string(b[:i+1]), i + 1
		}
	}
	if len(b) > 16 {
		return string(b), len(b)
	}
	return "", 0
}

// key handles one key; true when the editor is done.
func (e *editor) key(k string) bool {
	if e.asking {
		switch strings.ToLower(k) {
		case "y":
			e.asking = false
			if e.save() {
				return true
			}
		case "n":
			return true
		case "\x03", "\x07", "\x1b":
			e.asking = false
			e.message = "Cancelled"
		}
		return false
	}
	e.message = ""
	line := e.lines[e.row]
	switch k {
	case "\x18", "\x11": // Ctrl+X, Ctrl+Q
		if !e.modified {
			return true
		}
		e.asking = true
	case "\x13", "\x0f": // Ctrl+S, Ctrl+O
		e.save()
	case "\x1b[A", "\x1bOA", "\x10":
		e.move(e.row-1, -1)
	case "\x1b[B", "\x1bOB", "\x0e":
		e.move(e.row+1, -1)
	case "\x1b[C", "\x1bOC", "\x06":
		if e.col < len(line) {
			e.col++
		} else if e.row+1 < len(e.lines) {
			e.row, e.col = e.row+1, 0
		}
	case "\x1b[D", "\x1bOD", "\x02":
		if e.col > 0 {
			e.col--
		} else if e.row > 0 {
			e.row--
			e.col = len(e.lines[e.row])
		}
	case "\x1b[H", "\x1bOH", "\x1b[1~", "\x01":
		e.col = 0
	case "\x1b[F", "\x1bOF", "\x1b[4~", "\x05":
		e.col = len(line)
	case "\x1b[5~":
		_, rows := e.s.tty.Size()
		e.move(e.row-(rows-3), -1)
	case "\x1b[6~":
		_, rows := e.s.tty.Size()
		e.move(e.row+(rows-3), -1)
	case "\r", "\n":
		rest := append([]rune{}, line[e.col:]...)
		e.lines[e.row] = line[:e.col]
		e.lines = append(e.lines[:e.row+1], append([][]rune{rest}, e.lines[e.row+1:]...)...)
		e.row, e.col = e.row+1, 0
		e.modified = true
	case "\x7f", "\x08":
		if e.col > 0 {
			e.lines[e.row] = append(line[:e.col-1:e.col-1], line[e.col:]...)
			e.col--
			e.modified = true
		} else if e.row > 0 {
			prev := e.lines[e.row-1]
			e.col = len(prev)
			e.lines[e.row-1] = append(append([]rune{}, prev...), line...)
			e.lines = append(e.lines[:e.row], e.lines[e.row+1:]...)
			e.row--
			e.modified = true
		}
	case "\x1b[3~", "\x04":
		if e.col < len(line) {
			e.lines[e.row] = append(line[:e.col:e.col], line[e.col+1:]...)
			e.modified = true
		} else if e.row+1 < len(e.lines) {
			e.lines[e.row] = append(append([]rune{}, line...), e.lines[e.row+1]...)
			e.lines = append(e.lines[:e.row+1], e.lines[e.row+2:]...)
			e.modified = true
		}
	case "\x0b": // Ctrl+K: cut the line
		e.cut = append([]rune{}, line...)
		if len(e.lines) > 1 {
			e.lines = append(e.lines[:e.row], e.lines[e.row+1:]...)
			if e.row >= len(e.lines) {
				e.row = len(e.lines) - 1
			}
		} else {
			e.lines[0] = nil
		}
		e.col = 0
		e.modified = true
	case "\x15": // Ctrl+U: paste the cut line above
		if e.cut != nil {
			e.lines = append(e.lines[:e.row], append([][]rune{append([]rune{}, e.cut...)}, e.lines[e.row:]...)...)
			e.row++
			e.col = 0
			e.modified = true
		}
	case "\t":
		e.insert('\t')
	default:
		r, _ := utf8.DecodeRuneInString(k)
		if len(k) > 0 && k[0] != 0x1b && r >= 0x20 && r != 0x7f {
			e.insert(r)
		}
	}
	if e.col > len(e.lines[e.row]) {
		e.col = len(e.lines[e.row])
	}
	return false
}

func (e *editor) insert(r rune) {
	line := e.lines[e.row]
	next := make([]rune, 0, len(line)+1)
	next = append(append(append(next, line[:e.col]...), r), line[e.col:]...)
	e.lines[e.row] = next
	e.col++
	e.modified = true
}

// move goes to row (clamped), keeping the column where it can.
func (e *editor) move(row, _ int) {
	if row < 0 {
		row = 0
	}
	if row >= len(e.lines) {
		row = len(e.lines) - 1
	}
	e.row = row
}

func (e *editor) text() string {
	var b strings.Builder
	for _, l := range e.lines {
		b.WriteString(string(l))
		b.WriteByte('\n')
	}
	out := b.String()
	if len(e.lines) == 1 && len(e.lines[0]) == 0 {
		return ""
	}
	return out
}

// save writes the file if it still holds what was opened.
func (e *editor) save() bool {
	text := e.text()
	if err := e.s.host.WriteFile(e.path, text, e.expected); err != nil {
		e.message = "Not saved: " + err.Error()
		return false
	}
	e.expected = &text
	e.modified = false
	e.message = fmt.Sprintf("Saved %d lines", len(e.lines))
	return true
}

func (e *editor) draw() {
	cols, rows := e.s.tty.Size()
	body := rows - 3
	if body < 1 {
		body = 1
	}
	if e.row < e.top {
		e.top = e.row
	}
	if e.row >= e.top+body {
		e.top = e.row - body + 1
	}
	cur := width(e.lines[e.row], e.col)
	if cur < e.left {
		e.left = cur
	}
	if cur >= e.left+cols {
		e.left = cur - cols + 1
	}
	var b strings.Builder
	b.WriteString("\x1b[?25l\x1b[H")
	title := "  edit  " + e.shown
	if e.modified {
		title += "  (modified)"
	}
	b.WriteString("\x1b[7m" + pad(title, cols) + "\x1b[0m\r\n")
	for i := 0; i < body; i++ {
		b.WriteString("\x1b[2K")
		if r := e.top + i; r < len(e.lines) {
			b.WriteString(visible(e.lines[r], e.left, cols))
		}
		b.WriteString("\r\n")
	}
	b.WriteString("\x1b[2K")
	if e.asking {
		b.WriteString("\x1b[7m" + pad("Save changes? (y/n, Esc to go on editing)", cols) + "\x1b[0m")
	} else if e.message != "" {
		b.WriteString(pad("[ "+e.message+" ]", cols))
	}
	b.WriteString("\r\n\x1b[2K")
	b.WriteString(pad("^S Save   ^X Exit   ^K Cut line   ^U Paste line", cols))
	fmt.Fprintf(&b, "\x1b[%d;%dH\x1b[?25h", e.row-e.top+2, cur-e.left+1)
	e.s.tty.Write([]byte(b.String()))
}

func pad(s string, cols int) string {
	r := []rune(s)
	if len(r) > cols {
		return string(r[:cols])
	}
	return s + strings.Repeat(" ", cols-len(r))
}

// visible is the part of a line from screen column left, cols wide, tabs as spaces.
func visible(line []rune, left, cols int) string {
	var b strings.Builder
	w := 0
	for _, r := range line {
		cells := []rune{r}
		if r == '\t' {
			n := tabWidth - w%tabWidth
			cells = []rune(strings.Repeat(" ", n))
		}
		for _, c := range cells {
			if w >= left && w < left+cols {
				b.WriteRune(c)
			}
			w++
		}
	}
	return b.String()
}
