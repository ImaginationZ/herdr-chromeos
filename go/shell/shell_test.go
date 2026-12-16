package shell

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

const home = "/home/herdr-chromeos"

// fakeHost is the app as the shell sees it, in memory.
type fakeHost struct {
	mu      sync.Mutex
	files   map[string]string
	known   map[string]string // known_hosts name → fingerprint
	signer  ssh.Signer
	keyFile []byte     // the device key's file; the signer's key
	older   ssh.Signer // the older WebCrypto key, offered after it
	addr    string     // the test sshd's host:port
	user    string
	calls   []string
	adopted []string
	core    func(method string, params map[string]any) (any, error)
	tn      Tailnet
	wg      WireGuard
	xr      Xray
}

func newHost(t *testing.T) *fakeHost {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(priv)
	block, _ := ssh.MarshalPrivateKey(priv, "herdr-chromeos")
	return &fakeHost{files: map[string]string{}, known: map[string]string{}, signer: signer, keyFile: pem.EncodeToMemory(block), user: "tester"}
}

func (h *fakeHost) Home() string { return home }
func (h *fakeHost) ReadFile(p string) (string, bool, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if p == home+"/.ssh/id_ed25519.pub" {
		line, _ := h.DeviceKey()
		return line + "\n", true, nil
	}
	t, ok := h.files[p]
	return t, ok, nil
}
func (h *fakeHost) WriteFile(p, text string, expected *string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	now, ok := h.files[p]
	if (expected == nil) != !ok || (expected != nil && *expected != now) {
		return errors.New("The file changed outside Herdr. Reload before saving; your draft is still here.")
	}
	h.files[p] = text
	return nil
}
func (h *fakeHost) Remove(p string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.files, p)
	return nil
}
func (h *fakeHost) Files() ([]string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []string{home + "/.ssh/id_ed25519.pub"}
	for p := range h.files {
		out = append(out, p)
	}
	return out, nil
}
func (h *fakeHost) Mkdir(p string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.files[p+"/"] = ""
	return nil
}
func (h *fakeHost) Call(method string, params any) (json.RawMessage, error) {
	h.mu.Lock()
	h.calls = append(h.calls, method)
	core := h.core
	h.mu.Unlock()
	b, _ := json.Marshal(params)
	var p map[string]any
	json.Unmarshal(b, &p)
	if core == nil {
		return nil, &RPCError{Kind: "unknown_method", Message: method}
	}
	r, err := core(method, p)
	if err != nil {
		return nil, err
	}
	out, _ := json.Marshal(r)
	return out, nil
}
func (h *fakeHost) UpdateMachine(name string) (json.RawMessage, error) {
	return json.RawMessage(`{"machine":"` + name + `","version":"0.1.23"}`), nil
}
func (h *fakeHost) Resolve(target string) (Resolved, error) {
	host, port, _ := net.SplitHostPort(h.addr)
	n, _ := strconv.Atoi(port)
	user := h.user
	if at := strings.Index(target, "@"); at >= 0 {
		user = target[:at]
	}
	return Resolved{Alias: "box", Host: host, Port: n, User: user}, nil
}
func (h *fakeHost) Dial(host string, port int) (net.Conn, error) {
	return net.Dial("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
}
func (h *fakeHost) KnownHost(name string, k sshlink.HostKey) (Known, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	fp, ok := h.known[name]
	switch {
	case !ok:
		return Known{Status: "unknown"}, nil
	case fp == k.Fingerprint:
		return Known{Status: "known"}, nil
	}
	return Known{Status: "changed", Type: k.Type, Fingerprint: fp}, nil
}
func (h *fakeHost) AddKnownHost(name string, k sshlink.HostKey) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.known[name] = k.Fingerprint
	return nil
}
func (h *fakeHost) Keys() ([]byte, []ssh.Signer, error) {
	if h.older != nil {
		return h.keyFile, []ssh.Signer{h.older}, nil
	}
	return h.keyFile, nil, nil
}
func (h *fakeHost) DeviceKey() (string, string) {
	return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(h.signer.PublicKey()))) + " herdr-chromeos", sshlink.Fingerprint(h.signer.PublicKey())
}
func (h *fakeHost) Adopt(address string, c *sshlink.Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.adopted = append(h.adopted, address)
}
func (h *fakeHost) Installer() string { return "install-hc" }
func (h *fakeHost) Tailnet() Tailnet  { return h.tn }
func (h *fakeHost) Xray() Xray        { return h.xr }

func (h *fakeHost) WireGuard() WireGuard { return h.wg }

// screen collects what the shell writes.
type screen struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (s *screen) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.Write(p)
}

func (s *screen) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.String()
}

type running struct {
	t      *testing.T
	tty    *TTY
	out    *screen
	done   chan int
	cancel func()
}

func run(t *testing.T, h Host, argv ...string) *running {
	t.Helper()
	return runOn(t, h, nil, argv...)
}

// runOn is run with wait set on the terminal before the shell starts (TTY.OnWait).
func runOn(t *testing.T, h Host, wait func(bool), argv ...string) *running {
	t.Helper()
	out := &screen{}
	tty := NewTTY(out, 80, 24)
	tty.OnWait(wait)
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{t: t, tty: tty, out: out, done: make(chan int, 1), cancel: cancel}
	go func() { r.done <- New(h, tty).Run(ctx, argv, nil, "") }()
	t.Cleanup(func() { cancel(); tty.Close() })
	return r
}

func (r *running) typed(s string) { r.tty.Input([]byte(s)) }

// wait waits until the screen shows want, at most 10 s.
func (r *running) wait(want string) {
	r.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !strings.Contains(r.out.String(), want) {
		if time.Now().After(deadline) {
			r.t.Fatalf("the screen never showed %q; it has:\n%s", want, r.out.String())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// waitCount waits until the screen shows want n times.
func (r *running) waitCount(want string, n int) {
	r.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for strings.Count(r.out.String(), want) < n {
		if time.Now().After(deadline) {
			r.t.Fatalf("the screen never showed %q %d times; it has:\n%s", want, n, r.out.String())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (r *running) exited() int {
	r.t.Helper()
	select {
	case s := <-r.done:
		return s
	case <-time.After(10 * time.Second):
		r.t.Fatalf("the shell did not exit; the screen:\n%s", r.out.String())
	}
	return -1
}

func TestLinesPipesAndExit(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("x=hi; echo \"$x there\" | cat && echo ok\r")
	r.wait("hi there\r\nok\r\n")
	r.typed("nothing-here\r")
	r.wait("sh: nothing-here: command not found")
	r.typed("echo $?\r")
	r.wait("127\r\n")
	// History: up brings the last line back.
	r.typed("\x1b[A\r")
	r.wait("$ echo $?\r\n0\r\n")
	r.typed("exit 3\r")
	if s := r.exited(); s != 3 {
		t.Fatalf("exit status %d", s)
	}
}

func TestCtrlCAtThePromptAndInACommand(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("half a line\x03")
	r.wait("^C\r\n")
	r.typed("cat\r")
	time.Sleep(50 * time.Millisecond)
	r.typed("typed\r")
	r.wait("typed\r\ntyped\r\n")
	r.typed("\x03")
	r.wait("typed\r\ntyped\r\n\r\n")
	time.Sleep(50 * time.Millisecond)
	r.typed("echo after\r")
	r.wait("after\r\n")
	r.typed("\x04")
	if s := r.exited(); s != 0 {
		t.Fatalf("exit status %d", s)
	}
}

func TestFilesOfTheHome(t *testing.T) {
	h := newHost(t)
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("mkdir -p notes && echo 'Host box' > ~/.ssh/config && cp ~/.ssh/config notes/ && ls notes && cat notes/config\r")
	r.wait("config\r\nHost box\r\n")
	r.typed("mv notes/config notes/c2 && ls -a ~/notes; cd .ssh && pwd && ls\r")
	r.wait("c2\r\n" + home + "/.ssh\r\nconfig\r\nid_ed25519.pub\r\n")
	// The terminal's folder, as OSC 7 for the in-app core.
	r.wait("\x1b]7;file://herdr-chromeos" + home + "/.ssh\x1b\\")
	r.typed("echo more >> config; cat config; rm -r ~/notes; ls ~\r")
	r.wait("Host box\r\nmore\r\n")
	if h.files[home+"/.ssh/config"] != "Host box\nmore\n" {
		t.Fatalf("config: %q", h.files[home+"/.ssh/config"])
	}
	if _, ok := h.files[home+"/notes/c2"]; ok {
		t.Fatal("rm -r left notes/c2")
	}
	r.typed("touch ~/t && ls /; mkdir ~/a/b; echo end\r")
	r.wait("\x1b[1;34mhome\x1b[0m\r\n")
	r.wait("mkdir: cannot create directory '/home/herdr-chromeos/a/b': No such file or directory\r\nend\r\n")
	if text, ok := h.files[home+"/t"]; !ok || text != "" {
		t.Fatalf("touch: %q %v", text, ok)
	}
	r.typed("cat nope; cd /nowhere\r")
	r.wait("cat: nope: No such file or directory")
}

func TestKeygen(t *testing.T) {
	h := newHost(t)
	line, fp := h.DeviceKey()
	r := run(t, h, "sh", "-c", "ssh-keygen -lf ~/.ssh/id_ed25519.pub; ssh-keygen -y")
	r.wait("256 " + fp + " herdr-chromeos (ED25519)\r\n" + line + "\r\n")
	if s := r.exited(); s != 0 {
		t.Fatalf("status %d", s)
	}
}

func TestEditor(t *testing.T) {
	h := newHost(t)
	h.files[home+"/.ssh/config"] = "Host a\n"
	r := run(t, h, "edit", "~/.ssh/config")
	r.wait("^S Save")
	r.typed("\x05\rHost b") // the line's end, a new line
	r.typed("\x13")         // save
	r.wait("Saved")
	r.typed("x\x18") // a change, then exit: it asks
	r.wait("Save changes?")
	r.typed("n")
	if s := r.exited(); s != 0 {
		t.Fatalf("status %d", s)
	}
	if got := h.files[home+"/.ssh/config"]; got != "Host a\nHost b\n" {
		t.Fatalf("config: %q", got)
	}
}

func TestUnknownProgram(t *testing.T) {
	if Program("claude") {
		t.Fatal("claude is not a program here")
	}
	if !Program("hc") || !Program("sh") || !Program("ssh") {
		t.Fatal("the shell's programs")
	}
}

// ---- ssh, against an in-process sshd --------------------------------------

type sshd struct {
	addr     string
	hostKey  ssh.Signer
	password string
	code     string
	keys     []ssh.PublicKey
	mu       sync.Mutex
	logins   int
}

// startSshd serves a shell that echoes lines (`size` prints the PTY's size)
// and exec commands that print what they were given.
func startSshd(t *testing.T, password, code string, keys ...ssh.PublicKey) *sshd {
	_, hp, _ := ed25519.GenerateKey(rand.Reader)
	host, _ := ssh.NewSignerFromKey(hp)
	s := &sshd{hostKey: host, password: password, code: code, keys: keys}
	cfg := &ssh.ServerConfig{}
	cfg.PublicKeyCallback = func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		for _, want := range s.keys {
			if bytes.Equal(want.Marshal(), k.Marshal()) {
				return nil, nil
			}
		}
		return nil, errors.New("no")
	}
	if password != "" {
		cfg.PasswordCallback = func(_ ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
			if string(p) == s.password {
				return nil, nil
			}
			return nil, errors.New("no")
		}
	}
	if code != "" {
		cfg.KeyboardInteractiveCallback = func(_ ssh.ConnMetadata, ask ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			a, err := ask("", "Two steps.", []string{"Code: "}, []bool{true})
			if err == nil && len(a) == 1 && a[0] == s.code {
				return nil, nil
			}
			return nil, errors.New("no")
		}
	}
	cfg.AddHostKey(host)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	s.addr = ln.Addr().String()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serve(c, cfg)
		}
	}()
	return s
}

func (s *sshd) serve(c net.Conn, cfg *ssh.ServerConfig) {
	_, chans, reqs, err := ssh.NewServerConn(c, cfg)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.logins++
	s.mu.Unlock()
	go ssh.DiscardRequests(reqs)
	for nc := range chans {
		ch, creqs, err := nc.Accept()
		if err != nil {
			continue
		}
		go func() {
			defer ch.Close()
			var sizeMu sync.Mutex
			cols, rows := 0, 0
			size := func() (int, int) { sizeMu.Lock(); defer sizeMu.Unlock(); return cols, rows }
			for r := range creqs {
				switch r.Type {
				case "pty-req":
					var p struct {
						Term          string
						Cols, Rows    uint32
						Width, Height uint32
						Modes         string
					}
					ssh.Unmarshal(r.Payload, &p)
					sizeMu.Lock()
					cols, rows = int(p.Cols), int(p.Rows)
					sizeMu.Unlock()
					r.Reply(true, nil)
				case "window-change":
					var w struct{ Cols, Rows, Width, Height uint32 }
					ssh.Unmarshal(r.Payload, &w)
					sizeMu.Lock()
					cols, rows = int(w.Cols), int(w.Rows)
					sizeMu.Unlock()
					r.Reply(false, nil)
				case "shell":
					r.Reply(true, nil)
					go func() {
						fmt.Fprint(ch, "far$ ")
						buf := make([]byte, 0, 64)
						b := make([]byte, 1)
						for {
							if _, err := ch.Read(b); err != nil {
								return
							}
							if b[0] < 0x20 && b[0] != '\r' {
								continue // Ctrl+C and its kin reach the far side, which ignores them
							}
							if b[0] != '\r' {
								buf = append(buf, b[0])
								continue
							}
							line := string(buf)
							buf = buf[:0]
							switch line {
							case "exit":
								ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, 0))
								ch.Close()
								return
							case "size":
								c, r := size()
								fmt.Fprintf(ch, "\r\n%dx%d\r\nfar$ ", c, r)
							default:
								fmt.Fprintf(ch, "\r\nyou said %s\r\nfar$ ", line)
							}
						}
					}()
				case "exec":
					var e struct{ Command string }
					ssh.Unmarshal(r.Payload, &e)
					r.Reply(true, nil)
					fmt.Fprintf(ch, "ran %s\n", e.Command)
					ch.CloseWrite()
					ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, 7))
					return
				default:
					r.Reply(false, nil)
				}
			}
		}()
	}
}

func TestSshWithHostKeyQuestionAndPassword(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "hunter2", "")
	h.addr = d.addr
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("ssh box\r")
	r.wait("Are you sure you want to continue connecting (yes/no/[fingerprint])? ")
	r.typed("yes\r")
	r.wait("Warning: Permanently added")
	r.wait("tester@127.0.0.1's password: ")
	r.typed("wrong\r")
	r.wait("password: \r\ntester@127.0.0.1's password: ")
	if strings.Contains(r.out.String(), "wrong") {
		t.Fatal("a password was echoed")
	}
	r.typed("hunter2\r")
	r.wait("far$ ")
	r.typed("hello\r")
	r.wait("you said hello")
	r.tty.Resize(100, 30)
	time.Sleep(50 * time.Millisecond)
	r.typed("size\r")
	r.wait("100x30")
	r.typed("\x03exit\r") // Ctrl+C goes to the far side in a session
	r.wait("Connection to 127.0.0.1 closed.")
	r.wait("\x1b[0m $ ")
	if len(h.known) != 1 {
		t.Fatalf("known_hosts: %v", h.known)
	}
	// Known now: no question the second time; a command with no PTY when piped.
	r.typed("ssh box uptime | cat; echo status $?\r")
	r.waitCount("tester@127.0.0.1's password: ", 3)
	r.typed("hunter2\r")
	r.wait("ran uptime\r\nstatus 0\r\n") // the status of the pipeline: cat's
	if strings.Count(r.out.String(), "authenticity of host") != 1 {
		t.Fatal("asked about a known key")
	}
}

func TestSshChangedKeyFailsClosed(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "hunter2", "")
	h.addr = d.addr
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = "SHA256:other"
	r := run(t, h, "ssh", "box")
	r.wait("REMOTE HOST IDENTIFICATION HAS CHANGED")
	r.wait("Host key verification failed.")
	if s := r.exited(); s != 255 {
		t.Fatalf("status %d", s)
	}
}

// fakeCore is the in-app core's side of hc login: a machine, and what the
// login handed it.
func fakeCore(h *fakeHost, state string) {
	h.core = func(method string, p map[string]any) (any, error) {
		switch method {
		case "machine.list":
			return map[string]any{"machines": []any{map[string]any{"name": "box", "target": "box", "state": state, "version": "0.1.23"}}}, nil
		case "machine.connect":
			return map[string]any{"name": "box", "target": "box", "state": "connected", "version": "0.1.23"}, nil
		case "machine.add":
			return map[string]any{"name": "box", "target": p["target"], "version": "0.1.23"}, nil
		}
		return nil, &RPCError{Kind: "unknown_method", Message: method}
	}
}

func TestHcMachineLoginWithPassword(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "hunter2", "")
	h.addr = d.addr
	fakeCore(h, "needs_login")
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("hc machine ls\r")
	r.wait("needs login: hc machine login box")
	r.typed("hc machine login box\r")
	r.wait("(yes/no/[fingerprint])? ")
	r.typed("yes\r")
	r.wait("password: ")
	r.typed("hunter2\r")
	r.wait("logged in to box: connected") // as OpenSSH, nothing offered after a typed login
	if len(h.adopted) != 1 || h.adopted[0] != d.addr {
		t.Fatalf("adopted %v, want %s", h.adopted, d.addr)
	}
	if h.calls[len(h.calls)-1] != "machine.connect" {
		t.Fatalf("calls %v", h.calls)
	}
}

func TestHcMachineLoginWithCode(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "", "424242")
	h.addr = d.addr
	fakeCore(h, "needs_login")
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	r := run(t, h, "hc", "machine", "login", "box")
	r.wait("Two steps.\r\nCode: ")
	r.typed("424242\r")
	r.wait("logged in to box: connected")
	if s := r.exited(); s != 0 {
		t.Fatalf("status %d", s)
	}
}

func TestSshCopyID(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "hunter2", "")
	h.addr = d.addr
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	r := run(t, h, "ssh-copy-id", "box")
	r.wait(`ssh-copy-id: INFO: Source of key(s) to be installed: "` + h.Home() + `/.ssh/id_ed25519.pub"`)
	r.wait("tester@127.0.0.1's password: ")
	r.typed("hunter2\r")
	r.wait("ssh-copy-id: ERROR: Process exited with status 7") // the test sshd only says what it would run
	if s := r.exited(); s != 1 {
		t.Fatalf("status %d", s)
	}
}

func TestSshCopyIDKeyAlreadyThere(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "", "", h.signer.PublicKey())
	h.addr = d.addr
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	r := run(t, h, "ssh-copy-id", "box")
	r.wait("ssh-copy-id: WARNING: All keys were skipped because they already exist on the remote system.")
	if s := r.exited(); s != 0 {
		t.Fatalf("status %d", s)
	}
}

func TestSshCopyIDOverTheOlderKey(t *testing.T) {
	// The machine knows only the older WebCrypto key: it logs in, and the
	// device key's file is added all the same.
	h := newHost(t)
	_, op, _ := ed25519.GenerateKey(rand.Reader)
	h.older, _ = ssh.NewSignerFromKey(op)
	d := startSshd(t, "", "", h.older.PublicKey())
	h.addr = d.addr
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	r := run(t, h, "ssh-copy-id", "box")
	r.wait("ssh-copy-id: ERROR: Process exited with status 7") // it ran the script: the test sshd only says what it would run
	if s := r.exited(); s != 1 {
		t.Fatalf("status %d", s)
	}
}

func TestHcMachineLoginRefused(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "", "") // takes no key this app has, and no password
	h.addr = d.addr
	fakeCore(h, "needs_login")
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	r := run(t, h, "hc", "machine", "login", "box")
	r.wait("tester@127.0.0.1: Permission denied (publickey).")
	line, _ := h.DeviceKey()
	r.wait(line)
	r.wait("error: logging in to box failed\r\nhint: ssh said why, above\r\n")
	if s := r.exited(); s != 1 {
		t.Fatalf("status %d", s)
	}
	if len(h.adopted) != 0 {
		t.Fatal("a failed login was adopted")
	}
}

func TestHcMachineAddRidesTheDeviceKey(t *testing.T) {
	h := newHost(t)
	d := startSshd(t, "", "", h.signer.PublicKey())
	h.addr = d.addr
	fakeCore(h, "connected")
	h.known["[127.0.0.1]:"+d.addr[strings.LastIndex(d.addr, ":")+1:]] = sshlink.Fingerprint(d.hostKey.PublicKey())
	r := run(t, h, "hc", "machine", "add", "tester@box")
	r.wait("added box: tester@box answers, hc 0.1.23")
	if strings.Contains(r.out.String(), "[y/N]") {
		t.Fatal("offered the device key it logged in with")
	}
	if s := r.exited(); s != 0 {
		t.Fatalf("status %d", s)
	}
	_ = io.EOF
}

func TestHcErrorsAsHcPrintsThem(t *testing.T) {
	h := newHost(t)
	h.core = func(method string, p map[string]any) (any, error) {
		return nil, &RPCError{Kind: "machine_unknown", Message: `unknown machine "nope"`, Hint: "no machines yet: hc machine add <ssh-target>"}
	}
	r := run(t, h, "sh", "-c", "hc machine rm nope; hc machine rm nope --json")
	r.wait("error: unknown machine \"nope\"\r\nhint: no machines yet: hc machine add <ssh-target>\r\n")
	r.wait(`{"error":{"hint":"no machines yet: hc machine add \u003cssh-target\u003e","kind":"machine_unknown","message":"unknown machine \"nope\""}}`)
	if s := r.exited(); s != 1 {
		t.Fatalf("status %d", s)
	}
}

func TestHelpListsTheShellsCommands(t *testing.T) {
	h := newHost(t)
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("help\r")
	r.wait("ssh-keygen")
	r.wait("\x1b[0m $ ")
}
