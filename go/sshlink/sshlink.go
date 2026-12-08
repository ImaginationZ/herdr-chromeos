// Package sshlink is the SSH layer of the app's ByteLink: one authenticated
// SSH connection per target machine, and on it exec channels that run
// `hc connect`, whose stdin and stdout carry hc's protocol. It takes the SSH
// transport as a net.Conn, so the same code runs natively (tests, the
// link-check command) and in WebAssembly over Chrome's Direct Sockets.
//
// The lines never request a PTY, a shell, agent forwarding or port
// forwarding. The app's shell (go/shell) also opens interactive sessions on
// it (Session, with a PTY), and may log in with a password or
// keyboard-interactive answers a person types (Config.Password,
// Config.Challenge), as ssh would ask for them in a terminal.
package sshlink

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// HostKey is the key a target machine presented.
type HostKey struct {
	Address     string // host:port as configured: the key is bound to it
	Type        string // for example ssh-ed25519
	Fingerprint string // SHA256:<base64, no padding>, as ssh-keygen -l prints it
	Key         []byte // the wire-format public key
}

// HostKeyCheck decides whether to trust a presented host key. It may block
// while the owner compares the fingerprint.
type HostKeyCheck func(HostKey) error

// Config is one target machine.
type Config struct {
	Address      string // host:port, for host-key binding and messages
	User         string
	PrivateKey   []byte       // OpenSSH or PEM; offered first
	Passphrase   []byte       // empty when the key is not encrypted
	Signers      []ssh.Signer // keys held elsewhere (a WebCrypto key), offered after it in order
	CheckHostKey HostKeyCheck
	KeepAlive    time.Duration // how often to probe; 0 disables

	// Password asks a person for User's password; nil: no password login.
	Password func() (string, error)
	// Challenge answers keyboard-interactive questions (a code, a password);
	// nil: no keyboard-interactive login.
	Challenge ssh.KeyboardInteractiveChallenge
	// Tries is how often a password or a challenge is asked, as ssh's
	// NumberOfPasswordPrompts (default 3).
	Tries int
}

// methods are the authentication methods in OpenSSH's order: the keys first,
// then keyboard-interactive, then password.
func (cfg Config) methods(signers []ssh.Signer) []ssh.AuthMethod {
	tries := cfg.Tries
	if tries <= 0 {
		tries = 3
	}
	var m []ssh.AuthMethod
	if len(signers) > 0 {
		m = append(m, ssh.PublicKeys(signers...))
	}
	if cfg.Challenge != nil {
		m = append(m, ssh.RetryableAuthMethod(ssh.KeyboardInteractive(cfg.Challenge), tries))
	}
	if cfg.Password != nil {
		m = append(m, ssh.RetryableAuthMethod(ssh.PasswordCallback(cfg.Password), tries))
	}
	return m
}

// ErrHostKeyRejected wraps the reason CheckHostKey gave.
var ErrHostKeyRejected = errors.New("host key rejected")

// ErrPassphraseNeeded is returned for an encrypted key without a passphrase.
var ErrPassphraseNeeded = errors.New("the private key is encrypted: a passphrase is needed")

// HostKeyAlgorithms puts Ed25519 first, so the fingerprint the owner pins is
// the one `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints. No SHA-1.
var HostKeyAlgorithms = []string{
	ssh.KeyAlgoED25519,
	ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384, ssh.KeyAlgoECDSA521,
	ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256,
}

// Fingerprint returns a public key's SHA256 fingerprint in OpenSSH's format.
func Fingerprint(k ssh.PublicKey) string {
	sum := sha256.Sum256(k.Marshal())
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}

// Client is an authenticated SSH connection to one target machine.
type Client struct {
	cfg    Config
	client *ssh.Client

	mu    sync.Mutex
	ended bool
	err   error
	done  chan struct{}
}

// Open performs the SSH handshake over conn and authenticates with the key.
func Open(ctx context.Context, conn net.Conn, cfg Config) (*Client, error) {
	if cfg.CheckHostKey == nil {
		conn.Close()
		return nil, errors.New("sshlink: no host key check")
	}
	var signers []ssh.Signer
	if len(cfg.PrivateKey) > 0 || (len(cfg.Signers) == 0 && cfg.Password == nil && cfg.Challenge == nil) {
		signer, err := parseKey(cfg.PrivateKey, cfg.Passphrase)
		if err != nil {
			conn.Close()
			return nil, err
		}
		signers = append(signers, signer)
	}
	for _, s := range cfg.Signers {
		if s != nil {
			signers = append(signers, s)
		}
	}
	sc := &ssh.ClientConfig{
		User: cfg.User,
		Auth: cfg.methods(signers),
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			hk := HostKey{Address: cfg.Address, Type: key.Type(), Fingerprint: Fingerprint(key), Key: key.Marshal()}
			if err := cfg.CheckHostKey(hk); err != nil {
				return fmt.Errorf("%w: %v", ErrHostKeyRejected, err)
			}
			return nil
		},
		HostKeyAlgorithms: HostKeyAlgorithms,
	}
	type result struct {
		c     ssh.Conn
		chans <-chan ssh.NewChannel
		reqs  <-chan *ssh.Request
		err   error
	}
	res := make(chan result, 1)
	go func() {
		c, chans, reqs, err := ssh.NewClientConn(conn, cfg.Address, sc)
		res <- result{c, chans, reqs, err}
	}()
	var r result
	select {
	case r = <-res:
	case <-ctx.Done():
		conn.Close()
		return nil, ctx.Err()
	}
	if r.err != nil {
		conn.Close()
		return nil, r.err
	}
	c := &Client{cfg: cfg, client: ssh.NewClient(r.c, r.chans, r.reqs), done: make(chan struct{})}
	go func() { c.end(c.client.Wait()) }()
	if cfg.KeepAlive > 0 {
		go c.keepAlive(cfg.KeepAlive)
	}
	return c, nil
}

func parseKey(key, pass []byte) (ssh.Signer, error) {
	if len(pass) > 0 {
		return ssh.ParsePrivateKeyWithPassphrase(key, pass)
	}
	s, err := ssh.ParsePrivateKey(key)
	var missing *ssh.PassphraseMissingError
	if errors.As(err, &missing) {
		return nil, ErrPassphraseNeeded
	}
	return s, err
}

func (c *Client) end(err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ended {
		return
	}
	c.ended = true
	if err == nil {
		err = errors.New("connection closed")
	}
	c.err = err
	close(c.done)
}

// Done is closed when the SSH connection ends.
func (c *Client) Done() <-chan struct{} { return c.done }

// Err is why the connection ended, after Done.
func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

// Close ends the connection and every channel on it.
func (c *Client) Close() error {
	c.end(errors.New("closed by the client"))
	return c.client.Close()
}

// Probe sends one keepalive and waits for the answer: revalidation after wake
// or a network change.
func (c *Client) Probe(ctx context.Context) error {
	res := make(chan error, 1)
	go func() {
		_, _, err := c.client.SendRequest("keepalive@openssh.com", true, nil)
		res <- err
	}()
	select {
	case err := <-res:
		return err
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return c.Err()
	}
}

func (c *Client) keepAlive(every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-tick.C:
			ctx, cancel := context.WithTimeout(context.Background(), 2*every)
			err := c.Probe(ctx)
			cancel()
			if err != nil {
				// The reason first: closing makes Wait return, whose end would say only "closed".
				c.end(fmt.Errorf("keepalive: %w", err))
				c.client.Close()
				return
			}
		}
	}
}

// Exec is one exec channel: stdin and stdout of the remote command.
type Exec struct {
	session *ssh.Session
	stdin   io.WriteCloser
	stdout  io.Reader

	stderrMu sync.Mutex
	stderr   bytes.Buffer // the first few KiB, for an error message

	waitOnce sync.Once
	waitErr  error
	waited   chan struct{}
}

const stderrKeep = 4 << 10

type capped struct{ e *Exec }

func (w capped) Write(p []byte) (int, error) {
	w.e.stderrMu.Lock()
	defer w.e.stderrMu.Unlock()
	if room := stderrKeep - w.e.stderr.Len(); room > 0 {
		if len(p) > room {
			w.e.stderr.Write(p[:room])
		} else {
			w.e.stderr.Write(p)
		}
	}
	return len(p), nil
}

// Exec starts command on a new channel. The target's sshd may replace the
// command (a forced command); the channel is the same either way.
func (c *Client) Exec(ctx context.Context, command string) (*Exec, error) {
	type result struct {
		e   *Exec
		err error
	}
	res := make(chan result, 1)
	go func() {
		s, err := c.client.NewSession()
		if err != nil {
			res <- result{nil, err}
			return
		}
		e := &Exec{session: s, waited: make(chan struct{})}
		if e.stdin, err = s.StdinPipe(); err == nil {
			e.stdout, err = s.StdoutPipe()
		}
		if err == nil {
			s.Stderr = capped{e}
			err = s.Start(command)
		}
		if err != nil {
			s.Close()
			res <- result{nil, err}
			return
		}
		res <- result{e, nil}
	}()
	select {
	case r := <-res:
		return r.e, r.err
	case <-ctx.Done():
		go func() {
			if r := <-res; r.e != nil {
				r.e.Close()
			}
		}()
		return nil, ctx.Err()
	case <-c.done:
		return nil, c.Err()
	}
}

// Write sends bytes to the command's stdin.
func (e *Exec) Write(p []byte) (int, error) { return e.stdin.Write(p) }

// Read reads the command's stdout; io.EOF when it closed stdout.
func (e *Exec) Read(p []byte) (int, error) { return e.stdout.Read(p) }

// CloseWrite ends stdin; `hc connect` then finishes once the core hangs up.
func (e *Exec) CloseWrite() error { return e.stdin.Close() }

// Close ends the channel at once.
func (e *Exec) Close() error { return e.session.Close() }

// Wait waits for the command to exit and returns its status: nil for 0, an
// *ssh.ExitError otherwise, or why the channel ended without one.
func (e *Exec) Wait() error {
	e.waitOnce.Do(func() {
		e.waitErr = e.session.Wait()
		close(e.waited)
	})
	<-e.waited
	return e.waitErr
}

// Stderr returns the first few KiB the command wrote to stderr.
func (e *Exec) Stderr() string {
	e.stderrMu.Lock()
	defer e.stderrMu.Unlock()
	return e.stderr.String()
}

// Pty is the terminal an interactive session asks for.
type Pty struct {
	Term       string // TERM there, for example xterm-256color
	Cols, Rows int
}

// Session is an interactive session: a PTY, and a shell or a command, as
// `ssh host [command]` runs them in a terminal.
type Session struct {
	session *ssh.Session
	stdin   io.WriteCloser
	stdout  io.Reader
	stderr  io.Reader
}

// Session starts command (empty: the login shell) with a PTY of that size.
func (c *Client) Session(ctx context.Context, command string, pty Pty) (*Session, error) {
	type result struct {
		s   *Session
		err error
	}
	res := make(chan result, 1)
	go func() {
		s, err := c.client.NewSession()
		if err != nil {
			res <- result{nil, err}
			return
		}
		out := &Session{session: s}
		if out.stdin, err = s.StdinPipe(); err == nil {
			if out.stdout, err = s.StdoutPipe(); err == nil {
				out.stderr, err = s.StderrPipe()
			}
		}
		if err == nil {
			modes := ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 38400, ssh.TTY_OP_OSPEED: 38400}
			err = s.RequestPty(pty.Term, pty.Rows, pty.Cols, modes)
		}
		if err == nil {
			if command == "" {
				err = s.Shell()
			} else {
				err = s.Start(command)
			}
		}
		if err != nil {
			s.Close()
			res <- result{nil, err}
			return
		}
		res <- result{out, nil}
	}()
	select {
	case r := <-res:
		return r.s, r.err
	case <-ctx.Done():
		go func() {
			if r := <-res; r.s != nil {
				r.s.Close()
			}
		}()
		return nil, ctx.Err()
	case <-c.done:
		return nil, c.Err()
	}
}

// Write sends typed bytes to the session.
func (s *Session) Write(p []byte) (int, error) { return s.stdin.Write(p) }

// Stdout and Stderr are what the program there writes.
func (s *Session) Stdout() io.Reader { return s.stdout }
func (s *Session) Stderr() io.Reader { return s.stderr }

// Resize tells the PTY there its new size.
func (s *Session) Resize(cols, rows int) error { return s.session.WindowChange(rows, cols) }

// Close ends the session.
func (s *Session) Close() error { return s.session.Close() }

// Wait waits for the program there to end: nil for status 0, else an
// *ssh.ExitError or why it ended without one.
func (s *Session) Wait() error { return s.session.Wait() }
