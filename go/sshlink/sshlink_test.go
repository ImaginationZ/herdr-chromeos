package sshlink

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// server is an in-process sshd. Its exec "commands" stand in for a target:
//
//	cat       stdin to stdout, like `hc connect` piping to the core
//	banner    a non-protocol line first, then cat (an ssh banner or motd)
//	fail      a line on stderr, exit status 3
//	burst N   N bytes on stdout, then exit 0
//
// forced, when set, replaces every command, as authorized_keys' command= does.
type server struct {
	addr     string
	hostKey  ssh.Signer
	clientPK ssh.PublicKey
	forced   string

	mu    sync.Mutex
	conns []net.Conn
	seen  []string

	execs atomic.Int32 // exec channels open now
}

func keys(t *testing.T) (ssh.Signer, []byte, ssh.PublicKey) {
	t.Helper()
	_, hp, _ := ed25519.GenerateKey(rand.Reader)
	host, _ := ssh.NewSignerFromKey(hp)
	_, cp, _ := ed25519.GenerateKey(rand.Reader)
	block, err := ssh.MarshalPrivateKey(cp, "test")
	if err != nil {
		t.Fatal(err)
	}
	cs, _ := ssh.NewSignerFromKey(cp)
	return host, pem.EncodeToMemory(block), cs.PublicKey()
}

func start(t *testing.T) (*server, []byte) {
	t.Helper()
	host, key, pk := keys(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &server{addr: ln.Addr().String(), hostKey: host, clientPK: pk}
	cfg := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		if string(k.Marshal()) == string(pk.Marshal()) {
			return nil, nil
		}
		return nil, errors.New("unknown key")
	}}
	cfg.AddHostKey(host)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s.mu.Lock()
			s.conns = append(s.conns, c)
			s.mu.Unlock()
			go s.handle(c, cfg)
		}
	}()
	t.Cleanup(func() { ln.Close(); s.drop() })
	return s, key
}

func (s *server) note(v string) {
	s.mu.Lock()
	s.seen = append(s.seen, v)
	s.mu.Unlock()
}

func (s *server) requests() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.seen...)
}

func (s *server) drop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.conns {
		c.Close()
	}
	s.conns = nil
}

func (s *server) handle(c net.Conn, cfg *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(c, cfg)
	if err != nil {
		return
	}
	go func() {
		for r := range reqs {
			s.note("global:" + r.Type)
			r.Reply(r.Type == "keepalive@openssh.com", nil)
		}
	}()
	for nc := range chans {
		s.note("channel:" + nc.ChannelType())
		if nc.ChannelType() != "session" {
			nc.Reject(ssh.Prohibited, "no")
			continue
		}
		ch, creqs, err := nc.Accept()
		if err != nil {
			continue
		}
		go s.session(ch, creqs)
	}
}

func (s *server) session(ch ssh.Channel, reqs <-chan *ssh.Request) {
	defer ch.Close()
	for r := range reqs {
		s.note("chanreq:" + r.Type)
		if r.Type != "exec" {
			r.Reply(false, nil)
			continue
		}
		n := binary.BigEndian.Uint32(r.Payload)
		cmd := string(r.Payload[4 : 4+n])
		s.note("cmd:" + cmd)
		if s.forced != "" {
			cmd = s.forced
		}
		r.Reply(true, nil)
		s.execs.Add(1)
		status := run(cmd, ch)
		s.execs.Add(-1)
		ch.CloseWrite()
		ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, uint32(status)))
		return
	}
}

func run(cmd string, ch ssh.Channel) int {
	switch f := strings.Fields(cmd); {
	case len(f) == 1 && f[0] == "cat":
		io.Copy(ch, ch)
		return 0
	case len(f) == 1 && f[0] == "banner":
		io.WriteString(ch, "Welcome to the test target\n")
		io.Copy(ch, ch)
		return 0
	case len(f) == 1 && f[0] == "fail":
		io.WriteString(ch.Stderr(), "hc: no such session\n")
		return 3
	case len(f) == 2 && f[0] == "burst":
		var n int
		fmt.Sscan(f[1], &n)
		buf := make([]byte, 32<<10)
		for i := range buf {
			buf[i] = byte(i)
		}
		for n > 0 {
			k := min(n, len(buf))
			if _, err := ch.Write(buf[:k]); err != nil {
				return 1
			}
			n -= k
		}
		return 0
	default:
		io.WriteString(ch.Stderr(), "unknown command\n")
		return 127
	}
}

func (s *server) config(key []byte) Config {
	fp := Fingerprint(s.hostKey.PublicKey())
	return Config{Address: s.addr, User: "tester", PrivateKey: key, CheckHostKey: func(k HostKey) error {
		if k.Fingerprint != fp {
			return errors.New("not the pinned key")
		}
		return nil
	}}
}

func open(t *testing.T, s *server, cfg Config) *Client {
	t.Helper()
	conn, err := net.Dial("tcp", s.addr)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := Open(ctx, conn, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func execT(t *testing.T, c *Client, cmd string) *Exec {
	t.Helper()
	e, err := c.Exec(context.Background(), cmd)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestExecCarriesBytesBothWays(t *testing.T) {
	s, key := start(t)
	c := open(t, s, s.config(key))
	e := execT(t, c, "cat")
	msg := []byte(`{"jsonrpc":"2.0","id":1,"method":"hello"}` + "\n")
	if _, err := e.Write(msg); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(e, got); err != nil || string(got) != string(msg) {
		t.Fatalf("got %q %v", got, err)
	}
	e.CloseWrite()
	if err := e.Wait(); err != nil {
		t.Fatalf("exit: %v", err)
	}
}

func TestBannerLineBeforeProtocol(t *testing.T) {
	// Doriterm's hello reader skips non-JSON lines (hello.ts); the link must
	// pass them through unchanged rather than choke on them.
	s, key := start(t)
	c := open(t, s, s.config(key))
	e := execT(t, c, "banner")
	r := bufio.NewReader(e)
	line, _ := r.ReadString('\n')
	if line != "Welcome to the test target\n" {
		t.Fatalf("first line %q", line)
	}
	e.Write([]byte("x\n"))
	if l, _ := r.ReadString('\n'); l != "x\n" {
		t.Fatalf("echo %q", l)
	}
}

func TestLargeOutputArrivesWhole(t *testing.T) {
	// A terminal's first paint can be large; the SSH window must not stall it.
	s, key := start(t)
	c := open(t, s, s.config(key))
	const n = 8 << 20
	e := execT(t, c, fmt.Sprintf("burst %d", n))
	got, err := io.Copy(io.Discard, e)
	if err != nil || got != n {
		t.Fatalf("read %d of %d: %v", got, n, err)
	}
	if err := e.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestFailingCommandReportsStatusAndStderr(t *testing.T) {
	s, key := start(t)
	c := open(t, s, s.config(key))
	e := execT(t, c, "fail")
	io.Copy(io.Discard, e)
	var exit *ssh.ExitError
	if err := e.Wait(); !errors.As(err, &exit) || exit.ExitStatus() != 3 {
		t.Fatalf("wait = %v, want exit status 3", err)
	}
	if !strings.Contains(e.Stderr(), "no such session") {
		t.Fatalf("stderr %q", e.Stderr())
	}
}

func TestForcedCommandStillWorks(t *testing.T) {
	// The target's key is forced to `hc connect`; whatever the app asks for,
	// it gets that command's channel.
	s, key := start(t)
	s.forced = "cat"
	c := open(t, s, s.config(key))
	e := execT(t, c, "hc connect")
	e.Write([]byte("ping\n"))
	b := make([]byte, 5)
	if _, err := io.ReadFull(e, b); err != nil || string(b) != "ping\n" {
		t.Fatalf("%q %v", b, err)
	}
}

func TestOnlyExecIsRequested(t *testing.T) {
	s, key := start(t)
	c := open(t, s, s.config(key))
	e := execT(t, c, "cat")
	e.CloseWrite()
	e.Wait()
	c.Probe(context.Background())
	for _, r := range s.requests() {
		switch {
		case r == "channel:session", r == "chanreq:exec", strings.HasPrefix(r, "cmd:"), r == "global:keepalive@openssh.com":
		default:
			t.Errorf("client sent %s: only a session with exec, and keepalives, are allowed", r)
		}
	}
}

func TestSeveralChannelsAtOnce(t *testing.T) {
	// Each attach-capable connection is one channel; a machine may hold several.
	s, key := start(t)
	c := open(t, s, s.config(key))
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			e := execT(t, c, "cat")
			msg := fmt.Sprintf("channel %d\n", i)
			e.Write([]byte(msg))
			b := make([]byte, len(msg))
			if _, err := io.ReadFull(e, b); err != nil || string(b) != msg {
				t.Errorf("channel %d got %q %v", i, b, err)
			}
			e.Close()
		}(i)
	}
	wg.Wait()
	waitFor(t, "every channel to close", func() bool { return s.execs.Load() == 0 })
}

func TestCloseEndsRemoteCommand(t *testing.T) {
	s, key := start(t)
	c := open(t, s, s.config(key))
	e := execT(t, c, "cat")
	waitFor(t, "the command to start", func() bool { return s.execs.Load() == 1 })
	e.Close()
	waitFor(t, "the command to end", func() bool { return s.execs.Load() == 0 })
}

func TestHostKeyPinned(t *testing.T) {
	s, key := start(t)
	cfg := s.config(key)
	var offered HostKey
	cfg.CheckHostKey = func(k HostKey) error { offered = k; return errors.New("changed") }
	conn, _ := net.Dial("tcp", s.addr)
	_, err := Open(context.Background(), conn, cfg)
	if !errors.Is(err, ErrHostKeyRejected) {
		t.Fatalf("err = %v", err)
	}
	if offered.Type != ssh.KeyAlgoED25519 || offered.Address != s.addr || !strings.HasPrefix(offered.Fingerprint, "SHA256:") {
		t.Fatalf("offered %+v", offered)
	}
}

func TestWrongKeyRefused(t *testing.T) {
	s, key := start(t)
	_, other, _ := keys(t)
	cfg := s.config(key)
	cfg.PrivateKey = other
	conn, _ := net.Dial("tcp", s.addr)
	if _, err := Open(context.Background(), conn, cfg); err == nil {
		t.Fatal("an unknown client key logged in")
	}
}

func TestSignerInPlaceOfPrivateKey(t *testing.T) {
	// The app's device key: the private half stays in WebCrypto, so Open gets
	// a Signer and no key bytes.
	s, key := start(t)
	signer, err := ssh.ParsePrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	cfg := s.config(nil)
	cfg.Signers = []ssh.Signer{signer}
	e := execT(t, open(t, s, cfg), "cat")
	e.CloseWrite()
	if err := e.Wait(); err != nil {
		t.Fatalf("exit: %v", err)
	}
}

func TestKeyFileThenOlderSigner(t *testing.T) {
	// The device key's file is new and not yet on the machine; the older
	// WebCrypto key, offered after it, still logs in.
	s, key := start(t)
	known, err := ssh.ParsePrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	_, fresh, _ := ed25519.GenerateKey(rand.Reader)
	block, _ := ssh.MarshalPrivateKey(fresh, "new")
	cfg := s.config(pem.EncodeToMemory(block))
	cfg.Signers = []ssh.Signer{known}
	e := execT(t, open(t, s, cfg), "cat")
	e.CloseWrite()
	if err := e.Wait(); err != nil {
		t.Fatalf("exit: %v", err)
	}
}

func TestEncryptedKeyNeedsPassphrase(t *testing.T) {
	s, _ := start(t)
	_, cp, _ := ed25519.GenerateKey(rand.Reader)
	block, _ := ssh.MarshalPrivateKeyWithPassphrase(cp, "test", []byte("secret"))
	cfg := s.config(pem.EncodeToMemory(block))
	conn, _ := net.Dial("tcp", s.addr)
	if _, err := Open(context.Background(), conn, cfg); !errors.Is(err, ErrPassphraseNeeded) {
		t.Fatalf("err = %v, want ErrPassphraseNeeded", err)
	}
}

func TestDropEndsChannelsAndClient(t *testing.T) {
	s, key := start(t)
	c := open(t, s, s.config(key))
	e := execT(t, c, "cat")
	s.drop()
	if _, err := io.Copy(io.Discard, e); err != nil && !errors.Is(err, io.EOF) {
		t.Logf("read ended with %v", err)
	}
	select {
	case <-c.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("client did not notice the drop")
	}
	if _, err := c.Exec(context.Background(), "cat"); err == nil {
		t.Fatal("exec on a dead connection succeeded")
	}
}

type stallConn struct {
	net.Conn
	stall atomic.Bool
}

func (s *stallConn) Read(p []byte) (int, error) {
	for {
		n, err := s.Conn.Read(p)
		if !s.stall.Load() || err != nil {
			return n, err
		}
	}
}

func TestKeepAliveNoticesSilentDrop(t *testing.T) {
	s, key := start(t)
	cfg := s.config(key)
	cfg.KeepAlive = 50 * time.Millisecond
	raw, _ := net.Dial("tcp", s.addr)
	conn := &stallConn{Conn: raw}
	c, err := Open(context.Background(), conn, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	conn.stall.Store(true)
	select {
	case <-c.Done():
		if !strings.Contains(c.Err().Error(), "keepalive") {
			t.Fatalf("ended with %v", c.Err())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("keepalive did not notice")
	}
}

func TestOpenHonorsContext(t *testing.T) {
	s, key := start(t)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	conn, _ := net.Dial("tcp", ln.Addr().String())
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := Open(ctx, conn, s.config(key)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v", err)
	}
}

// TestTargetHello runs against a real target when HC_LINK_TARGET is set:
// HC_LINK_TARGET=127.0.0.1:2223 HC_LINK_KEY=~/ovis-chromeos-test/hc_test_key
// HC_LINK_FINGERPRINT=SHA256:... go test -run TargetHello ./sshlink
func TestTargetHello(t *testing.T) {
	addr := os.Getenv("HC_LINK_TARGET")
	if addr == "" {
		t.Skip("HC_LINK_TARGET not set")
	}
	key, err := os.ReadFile(os.Getenv("HC_LINK_KEY"))
	if err != nil {
		t.Fatal(err)
	}
	fp := os.Getenv("HC_LINK_FINGERPRINT")
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := Open(ctx, conn, Config{Address: addr, User: os.Getenv("USER"), PrivateKey: key, CheckHostKey: func(k HostKey) error {
		if k.Fingerprint != fp {
			return fmt.Errorf("%s %s is not the pinned key", k.Type, k.Fingerprint)
		}
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	e, err := c.Exec(ctx, "hc connect")
	if err != nil {
		t.Fatal(err)
	}
	e.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1}}` + "\n"))
	line, err := bufio.NewReader(e).ReadString('\n')
	if err != nil || !strings.Contains(line, `"generation":1`) {
		t.Fatalf("hello answer %q %v (stderr %q)", line, err, e.Stderr())
	}
	t.Logf("hello: %.120s", line)
}
