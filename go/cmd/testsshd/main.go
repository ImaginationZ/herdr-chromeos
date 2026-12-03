// Command testsshd is an SSH server for this project's end-to-end tests. Each
// exec channel runs one fixed command (by default `hc connect`) with stdin and
// stdout on the channel, in an isolated hc session under a scratch
// directory, as Doriterm's own integration test does. It accepts one
// generated client key, and the keys in <scratch>/authorized_keys (read on
// each login, so a test can authorize a key the app made), and nothing else:
// no shell, PTY or forwarding.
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
	"syscall"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

func main() {
	hc := flag.String("hc", "hc", "the hc binary")
	listen := flag.String("listen", "127.0.0.1:0", "address to listen on")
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
		if string(k.Marshal()) == want || isAuthorized(authorized, k) {
			return nil, nil
		}
		return nil, errors.New("unknown key")
	}}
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
			go serve(c, cfg, hcPath, scratch, env)
		}
	}()
	io.Copy(io.Discard, os.Stdin) // until the test closes our stdin
	ln.Close()
	stop := exec.Command(hcPath, "server", "stop")
	stop.Env, stop.Dir = env, scratch
	stop.Run()
}

func serve(c net.Conn, cfg *ssh.ServerConfig, hc, dir string, env []string) {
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
		go session(ch, creqs, hc, dir, env)
	}
}

func session(ch ssh.Channel, reqs <-chan *ssh.Request, hc, dir string, env []string) {
	defer ch.Close()
	for r := range reqs {
		if r.Type != "exec" {
			r.Reply(false, nil)
			continue
		}
		r.Reply(true, nil) // like a forced command: always hc connect
		cmd := exec.Command(hc, "connect")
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
