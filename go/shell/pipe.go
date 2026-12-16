package shell

import (
	"context"
	"io"
	"sync"
)

// Pipe is a command's stdin when it is not the terminal: bytes come in
// with Write as they arrive and the end with Close, and Read blocks a
// goroutine, never the writer. A helper in the in-app Linux (`echo x | wg
// pubkey`) feeds one this way.
type Pipe struct {
	ctx context.Context

	mu     sync.Mutex
	cond   *sync.Cond
	buf    []byte
	closed bool
	// wait is told when a reader starts waiting (true) and when it has
	// bytes or the end (false), as the TTY's is.
	wait func(waiting bool)
}

// NewPipe is an empty pipe; Read gives up when ctx ends.
func NewPipe(ctx context.Context, wait func(waiting bool)) *Pipe {
	p := &Pipe{ctx: ctx, wait: wait}
	p.cond = sync.NewCond(&p.mu)
	context.AfterFunc(ctx, func() {
		p.mu.Lock()
		p.cond.Broadcast()
		p.mu.Unlock()
	})
	return p
}

// Write adds bytes to read; after Close they are dropped.
func (p *Pipe) Write(b []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.buf = append(p.buf, b...)
		p.cond.Broadcast()
	}
	return len(b), nil
}

// Close is the end of input: Read gives what is left, then io.EOF.
func (p *Pipe) Close() error {
	p.mu.Lock()
	p.closed = true
	p.cond.Broadcast()
	p.mu.Unlock()
	return nil
}

func (p *Pipe) Read(b []byte) (n int, err error) {
	p.mu.Lock()
	var waited func(bool)
	defer func() {
		p.mu.Unlock()
		if waited != nil {
			waited(false)
		}
	}()
	for len(p.buf) == 0 {
		if p.closed {
			return 0, io.EOF
		}
		if err := p.ctx.Err(); err != nil {
			return 0, err
		}
		if waited == nil && p.wait != nil {
			waited = p.wait
			p.mu.Unlock()
			waited(true)
			p.mu.Lock()
			continue
		}
		p.cond.Wait()
	}
	n = copy(b, p.buf)
	p.buf = p.buf[n:]
	return n, nil
}
