package shell

import (
	"context"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// waits records what a helper is told about input.
type waits struct {
	mu   sync.Mutex
	seen []bool
}

func (w *waits) f(waiting bool) {
	w.mu.Lock()
	w.seen = append(w.seen, waiting)
	w.mu.Unlock()
}

func (w *waits) list() []bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]bool(nil), w.seen...)
}

// A helper in a pipe: stdin from a Pipe with its end, stdout and stderr
// apart and without a terminal's \r.
func TestRunWithPipes(t *testing.T) {
	var w waits
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pipe := NewPipe(ctx, w.f)
	out, errs := &screen{}, &screen{}
	tty := NewTTY(io.Discard, 80, 24)
	done := make(chan int, 1)
	go func() {
		done <- New(newHost(t), tty).RunWith(ctx, []string{"cat", "-", "missing"}, nil, "", Stdio{In: pipe, Out: out, Err: errs})
	}()
	deadline := time.Now().Add(5 * time.Second)
	for len(w.list()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := w.list(); len(got) == 0 || !got[0] {
		t.Fatalf("cat reading a pipe said nothing of waiting: %v", got)
	}
	pipe.Write([]byte("one\ntwo"))
	pipe.Close()
	select {
	case status := <-done:
		if status != 1 {
			t.Fatalf("status %d, want 1 (missing)", status)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cat never saw the end of input")
	}
	if out.String() != "one\ntwo" {
		t.Fatalf("stdout %q", out.String())
	}
	if !strings.HasPrefix(errs.String(), "cat: missing: ") || strings.Contains(errs.String(), "\r") {
		t.Fatalf("stderr %q", errs.String())
	}
	if got := w.list(); got[len(got)-1] {
		t.Fatalf("still waiting after the end: %v", got)
	}
}

// A command that reads the terminal says so; one that does not, never does,
// so what is typed meanwhile stays where it is (bash's, in the in-app Linux).
func TestTerminalSaysWhenItWaits(t *testing.T) {
	var w waits
	r := runOn(t, newHost(t), w.f, "sh", "-c", "echo first; cat; echo after")
	r.wait("first\r\n")
	deadline := time.Now().Add(5 * time.Second)
	for len(w.list()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := w.list(); len(got) != 1 || !got[0] {
		t.Fatalf("cat waiting: %v", got)
	}
	r.typed("hi\r")
	r.wait("hi\r\nhi\r\n")
	r.typed("\x04")
	r.wait("after\r\n")
	if status := r.exited(); status != 0 {
		t.Fatalf("status %d", status)
	}
	got := w.list()
	if got[len(got)-1] {
		t.Fatalf("still waiting after cat: %v", got)
	}

	var quiet waits
	r2 := runOn(t, newHost(t), quiet.f, "sh", "-c", "echo only")
	r2.wait("only\r\n")
	r2.exited()
	if len(quiet.list()) != 0 {
		t.Fatalf("echo said it waited: %v", quiet.list())
	}
}

// nc as OpenSSH's ProxyCommand runs it: stdin out, the reply back, and the
// end of stdin passed on.
func TestNc(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		b, _ := io.ReadAll(c)
		c.Write([]byte("got " + string(b)))
		c.Close()
	}()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	pipe := NewPipe(ctx, nil)
	out, errs := &screen{}, &screen{}
	port := strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
	done := make(chan int, 1)
	go func() {
		done <- New(newHost(t), NewTTY(io.Discard, 80, 24)).RunWith(ctx, []string{"nc", "127.0.0.1", port}, nil, "", Stdio{In: pipe, Out: out, Err: errs})
	}()
	pipe.Write([]byte("ping"))
	pipe.Close()
	select {
	case status := <-done:
		if status != 0 || out.String() != "got ping" {
			t.Fatalf("status %d, stdout %q, stderr %q", status, out.String(), errs.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("nc did not end; stdout %q", out.String())
	}

	r := run(t, newHost(t), "nc", "-X", "4", "-x", "127.0.0.1:1080", "box", "22")
	r.wait("nc: proxy protocol 4: only 5 and connect\r\n")
	if r.exited() != 1 {
		t.Fatal("nc -X 4 did not fail")
	}
}
