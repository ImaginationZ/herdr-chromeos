// Command testsshd is an SSH server for this project's end-to-end tests. Each
// exec channel runs one fixed command (by default `hc connect`) with stdin and
// stdout on the channel, in an isolated hc session under a scratch
// directory, as Doriterm's own integration test does. It accepts one
// generated client key, and the keys in <scratch>/authorized_keys (read on
// each login, so a test can authorize a key the app made), and nothing else:
// no forwarding.
//
// For This computer's shell (go/shell), and only with its flags: -password
// and -code also take a password or a keyboard-interactive code for any
// user; -sh runs an exec channel's command other than `hc connect` with
// `sh -c` in the scratch home (whose ~/.ssh/authorized_keys counts too), and
// serves a PTY "shell" that answers each line typed with `you said <line>`,
// shows another control byte as ^X and ends at Ctrl+D on an empty line; with
// -pty as well, a session that asked for a PTY runs `sh` on a real one with
// the modes the client sent, as OpenSSH's sshd does
// (`size` prints the PTY's size, `exit` ends it).
//
// It prints one JSON line when it listens:
//
//	{"address":"127.0.0.1:N","fingerprint":"SHA256:…","key":"<path>","scratch":"<dir>","authorizedKeys":"<path>"}
//
// and runs until stdin closes, then stops the core and removes the scratch
// directory.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

func main() {
	hc := flag.String("hc", "hc", "the hc binary")
	listen := flag.String("listen", "127.0.0.1:0", "address to listen on")
	password := flag.String("password", "", "a password it also takes")
	code := flag.String("code", "", "a keyboard-interactive code it also takes")
	withSh := flag.Bool("sh", false, "run other exec commands with sh -c, and serve a PTY shell")
	withPty := flag.Bool("pty", false, "with -sh: run a session that asked for a PTY on a real one, with the client's modes")
	flag.Parse()
	scratch, err := os.MkdirTemp("", "herdr-chromeos-testsshd-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(scratch)
	hcPath, err := exec.LookPath(*hc)
	if err != nil {
		log.Fatal(err)
	}

	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	host, _ := ssh.NewSignerFromKey(hostPriv)
	_, clientPriv, _ := ed25519.GenerateKey(rand.Reader)
	block, _ := ssh.MarshalPrivateKey(clientPriv, "herdr-chromeos testsshd")
	keyPath := filepath.Join(scratch, "client_key")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(block), 0o600); err != nil {
		log.Fatal(err)
	}
	clientSigner, _ := ssh.NewSignerFromKey(clientPriv)
	want := string(clientSigner.PublicKey().Marshal())

	authorized := filepath.Join(scratch, "authorized_keys")
	cfg := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, k ssh.PublicKey) (*ssh.Permissions, error) {
		if string(k.Marshal()) == want || isAuthorized(authorized, k) || (*withSh && isAuthorized(filepath.Join(scratch, ".ssh", "authorized_keys"), k)) {
			return nil, nil
		}
		return nil, errors.New("unknown key")
	}}
	if *password != "" {
		cfg.PasswordCallback = func(_ ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
			if string(p) == *password {
				return nil, nil
			}
			return nil, errors.New("wrong password")
		}
	}
	if *code != "" {
		cfg.KeyboardInteractiveCallback = func(_ ssh.ConnMetadata, ask ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			a, err := ask("", "testsshd asks for a code.", []string{"Verification code: "}, []bool{false})
			if err == nil && len(a) == 1 && a[0] == *code {
				return nil, nil
			}
			return nil, errors.New("wrong code")
		}
	}
	cfg.AddHostKey(host)

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + scratch,
		"HC_SESSION=herdr-chromeos-test",
		"HC_SOCKET=" + filepath.Join(scratch, "s.sock"),
		"XDG_STATE_HOME=" + filepath.Join(scratch, "state"),
		"XDG_RUNTIME_DIR=" + filepath.Join(scratch, "run"),
		"XDG_CONFIG_HOME=" + filepath.Join(scratch, "config"),
	}
	json.NewEncoder(os.Stdout).Encode(map[string]string{
		"address": ln.Addr().String(), "fingerprint": sshlink.Fingerprint(host.PublicKey()),
		"key": keyPath, "scratch": scratch, "authorizedKeys": authorized,
	})

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go serve(c, cfg, hcPath, scratch, env, *withSh, *withPty)
		}
	}()
	io.Copy(io.Discard, os.Stdin) // until the test closes our stdin
	ln.Close()
	stop := exec.Command(hcPath, "server", "stop")
	stop.Env, stop.Dir = env, scratch
	stop.Run()
}

func serve(c net.Conn, cfg *ssh.ServerConfig, hc, dir string, env []string, withSh, withPty bool) {
	_, chans, reqs, err := ssh.NewServerConn(c, cfg)
	if err != nil {
		return
	}
	go func() {
		for r := range reqs {
			r.Reply(r.Type == "keepalive@openssh.com", nil)
		}
	}()
	for nc := range chans {
		if nc.ChannelType() != "session" {
			nc.Reject(ssh.Prohibited, "only sessions")
			continue
		}
		ch, creqs, err := nc.Accept()
		if err != nil {
			continue
		}
		go session(ch, creqs, hc, dir, env, withSh, withPty)
	}
}

func session(ch ssh.Channel, reqs <-chan *ssh.Request, hc, dir string, env []string, withSh, withPty bool) {
	defer ch.Close()
	var sizeMu sync.Mutex
	cols, rows := 0, 0
	modes, hasPty := "", false
	for r := range reqs {
		if withSh && r.Type == "pty-req" {
			var p struct {
				Term                    string
				Cols, Rows, Width, High uint32
				Modes                   string
			}
			ssh.Unmarshal(r.Payload, &p)
			sizeMu.Lock()
			cols, rows = int(p.Cols), int(p.Rows)
			sizeMu.Unlock()
			modes, hasPty = p.Modes, true
			r.Reply(true, nil)
			continue
		}
		if withSh && r.Type == "window-change" {
			var w struct{ Cols, Rows, Width, High uint32 }
			ssh.Unmarshal(r.Payload, &w)
			sizeMu.Lock()
			cols, rows = int(w.Cols), int(w.Rows)
			sizeMu.Unlock()
			continue
		}
		if withPty && hasPty && (r.Type == "shell" || r.Type == "exec") {
			var e struct{ Command string }
			if r.Type == "exec" {
				ssh.Unmarshal(r.Payload, &e)
			}
			r.Reply(true, nil)
			go func() { ptyShell(ch, e.Command, dir, env, modes, cols, rows); ch.Close() }()
			continue
		}
		if withSh && r.Type == "shell" {
			r.Reply(true, nil)
			go echoShell(ch, func() (int, int) { sizeMu.Lock(); defer sizeMu.Unlock(); return cols, rows })
			continue
		}
		if r.Type != "exec" {
			r.Reply(false, nil)
			continue
		}
		var e struct{ Command string }
		ssh.Unmarshal(r.Payload, &e)
		r.Reply(true, nil) // like a forced command: always hc connect
		cmd := exec.Command(hc, "connect")
		if withSh && e.Command != "hc connect" {
			cmd = exec.Command("sh", "-c", e.Command)
		}
		cmd.Env, cmd.Dir = env, dir
		cmd.Stdin, cmd.Stdout, cmd.Stderr = ch, ch, ch.Stderr()
		status := 0
		if err := cmd.Run(); err != nil {
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				if ws, ok := exit.Sys().(syscall.WaitStatus); ok {
					status = ws.ExitStatus()
				}
			} else {
				fmt.Fprintln(ch.Stderr(), err)
				status = 127
			}
		}
		ch.CloseWrite()
		ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, uint32(status)))
		return
	}
}

// echoShell is the -sh PTY shell: each line typed comes back as `you said …`.
func echoShell(ch ssh.Channel, size func() (int, int)) {
	fmt.Fprint(ch, "testsshd$ ")
	var line []byte
	b := make([]byte, 1)
	for {
		if _, err := ch.Read(b); err != nil {
			return
		}
		switch {
		case b[0] == '\r':
			switch text := string(line); text {
			case "exit":
				fmt.Fprint(ch, "\r\n")
				ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, 0))
				ch.Close()
				return
			case "size":
				c, r := size()
				fmt.Fprintf(ch, "\r\n%dx%d\r\ntestsshd$ ", c, r)
			default:
				fmt.Fprintf(ch, "\r\nyou said %s\r\ntestsshd$ ", text)
			}
			line = line[:0]
		case b[0] == 4 && len(line) == 0: // Ctrl+D on an empty line ends it, as a shell's EOF
			fmt.Fprint(ch, "\r\n")
			ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, 0))
			ch.Close()
			return
		case b[0] < 0x20: // another control byte shows as ^X, so a test sees it arrived
			fmt.Fprintf(ch, "^%c", b[0]+'@')
		case b[0] >= 0x20:
			line = append(line, b[0])
			ch.Write(b) // the PTY's echo
		}
	}
}

// isAuthorized reports whether k is a line of an authorized_keys file.
func isAuthorized(path string, k ssh.PublicKey) bool {
	rest, err := os.ReadFile(path)
	for err == nil && len(rest) > 0 {
		var pk ssh.PublicKey
		pk, _, _, rest, err = ssh.ParseAuthorizedKey(rest)
		if err == nil && string(pk.Marshal()) == string(k.Marshal()) {
			return true
		}
	}
	return false
}
