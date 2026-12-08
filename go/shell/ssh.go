package shell

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

// knownHostsName is the name ssh looks a host up by in known_hosts.
func knownHostsName(host string, port int) string {
	h := strings.ToLower(host)
	if port == 22 {
		return h
	}
	return fmt.Sprintf("[%s]:%d", h, port)
}

// loginResult is a connection made in the terminal, and how it got in.
type loginResult struct {
	client *sshlink.Client
	to     Resolved
	// typed: a password or a code got it in, not a key.
	typed bool
	// byDeviceKey: the device key's file (~/.ssh/id_ed25519) signed the
	// login, not the older WebCrypto key nor a typed answer.
	byDeviceKey bool
}

// signed reports which key signed a login: x/crypto/ssh asks a key to sign
// only once the server accepts it.
type signed struct {
	ssh.Signer
	did *atomic.Bool
}

func (s signed) Sign(r io.Reader, data []byte) (*ssh.Signature, error) {
	s.did.Store(true)
	return s.Signer.Sign(r, data)
}

// signedAlg keeps an RSA key's choice of algorithm (rsa-sha2-256, -512).
type signedAlg struct {
	signed
	alg ssh.AlgorithmSigner
}

func (s signedAlg) SignWithAlgorithm(r io.Reader, data []byte, algorithm string) (*ssh.Signature, error) {
	s.did.Store(true)
	return s.alg.SignWithAlgorithm(r, data, algorithm)
}

func watched(k ssh.Signer, did *atomic.Bool) ssh.Signer {
	if a, ok := k.(ssh.AlgorithmSigner); ok {
		return signedAlg{signed{k, did}, a}
	}
	return signed{k, did}
}

// dial connects as the Host says: directly, or through its ProxyCommand's
// proxy on the app's loopback (go/proxydial), where the app's Xray listens.
func (s *Shell) dial(ctx context.Context, to Resolved) (net.Conn, error) {
	if to.Proxy == nil {
		conn, err := s.host.Dial(to.Host, to.Port)
		if err != nil {
			return nil, fmt.Errorf("ssh: connect to host %s port %d: %v", to.Host, to.Port, err)
		}
		return conn, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	conn, err := proxydial.Dial(ctx, *to.Proxy, to.Host, to.Port)
	if err != nil {
		return nil, fmt.Errorf("ssh: connect to host %s port %d through ProxyCommand's %v", to.Host, to.Port, err)
	}
	return conn, nil
}

// errVerification is ssh's "Host key verification failed.", already printed.
var errVerification = errors.New("Host key verification failed.")

// errDenied is a refused login, already printed as ssh prints it.
type errDenied struct{ methods []string }

func (e errDenied) Error() string { return "Permission denied" }

// login connects to target as ssh does in a terminal: the host key asked
// here if known_hosts lacks it, the device key first, then a code or a
// password, each asked here. Questions and errors go to the terminal.
func (s *Shell) login(ctx context.Context, target string, user string, port int) (*loginResult, error) {
	to, err := s.host.Resolve(target)
	if err != nil {
		return nil, err
	}
	if user != "" {
		to.User = user
	}
	if port > 0 {
		to.Port = port
	}
	out := crlf{s.tty}
	conn, err := s.dial(ctx, to)
	if err != nil {
		return nil, err
	}
	name := knownHostsName(to.Host, to.Port)
	typed := false
	var mu sync.Mutex
	var tried []string
	note := func(m string) {
		mu.Lock()
		defer mu.Unlock()
		for _, t := range tried {
			if t == m {
				return
			}
		}
		tried = append(tried, m)
	}
	privateKey, others, err := s.host.Keys()
	if err != nil {
		return nil, fmt.Errorf("the device key: %w", err)
	}
	var byDeviceKey atomic.Bool
	var signers []ssh.Signer
	if len(privateKey) > 0 {
		k, err := ssh.ParsePrivateKey(privateKey)
		if err != nil {
			return nil, fmt.Errorf("ssh: ~/.ssh/id_ed25519: %v", err)
		}
		signers = append(signers, watched(k, &byDeviceKey))
	}
	signers = append(signers, others...)
	cfg := sshlink.Config{
		Address: to.Address(),
		User:    to.User,
		Signers: signers,
		CheckHostKey: func(k sshlink.HostKey) error {
			return s.checkHostKey(ctx, name, to, k)
		},
		Password: func() (string, error) {
			note("password")
			fmt.Fprintf(out, "%s@%s's password: ", to.User, to.Host)
			pw, err := readLine(ctx, s.tty, false)
			if err != nil {
				return "", err
			}
			typed = true
			return pw, nil
		},
		Challenge: func(_, instruction string, questions []string, echos []bool) ([]string, error) {
			note("keyboard-interactive")
			if instruction != "" {
				fmt.Fprintf(out, "%s\n", instruction)
			}
			answers := make([]string, len(questions))
			for i, q := range questions {
				fmt.Fprint(out, q)
				a, err := readLine(ctx, s.tty, echos[i])
				if err != nil {
					return nil, err
				}
				answers[i] = a
			}
			if len(questions) > 0 {
				typed = true
			}
			return answers, nil
		},
		KeepAlive: 15e9,
	}
	if len(cfg.Signers) > 0 {
		note("publickey")
	}
	// Questions run in cooked mode: Ctrl+C gives up.
	c, err := sshlink.Open(ctx, conn, cfg)
	if err != nil {
		switch {
		case errors.Is(err, sshlink.ErrHostKeyRejected):
			return nil, errVerification
		case ctx.Err() != nil:
			return nil, ctx.Err()
		case strings.Contains(err.Error(), "unable to authenticate"):
			return nil, errDenied{tried}
		}
		return nil, fmt.Errorf("ssh: %s: %v", to.Host, err)
	}
	return &loginResult{client: c, to: to, typed: typed, byDeviceKey: byDeviceKey.Load()}, nil
}

// checkHostKey is ssh's StrictHostKeyChecking=ask, in the terminal.
func (s *Shell) checkHostKey(ctx context.Context, name string, to Resolved, k sshlink.HostKey) error {
	out := crlf{s.tty}
	known, err := s.host.KnownHost(name, k)
	if err != nil {
		return err
	}
	kind := keyKind(k.Type)
	switch known.Status {
	case "known":
		return nil
	case "revoked":
		fmt.Fprintf(out, "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n")
		fmt.Fprintf(out, "@       WARNING: REVOKED HOST KEY DETECTED!               @\n")
		fmt.Fprintf(out, "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n")
		fmt.Fprintf(out, "The %s host key for %s is marked as revoked.\n", kind, name)
		fmt.Fprintf(out, "%s\n", errVerification)
		return errVerification
	case "changed":
		fmt.Fprintf(out, "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n")
		fmt.Fprintf(out, "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n")
		fmt.Fprintf(out, "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n")
		fmt.Fprintf(out, "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\n")
		fmt.Fprintf(out, "Someone could be eavesdropping on you right now (man-in-the-middle attack)!\n")
		fmt.Fprintf(out, "It is also possible that a host key has just been changed.\n")
		fmt.Fprintf(out, "The fingerprint for the %s key sent by the remote host is\n%s.\n", kind, k.Fingerprint)
		fmt.Fprintf(out, "~/.ssh/known_hosts has %s %s for %s.\n", known.Type, known.Fingerprint, name)
		fmt.Fprintf(out, "If the machine's key did change, remove its line from ~/.ssh/known_hosts.\n")
		fmt.Fprintf(out, "Host key for %s has changed and you have requested strict checking.\n", name)
		fmt.Fprintf(out, "%s\n", errVerification)
		return errVerification
	}
	shown := name
	if strings.HasPrefix(name, "[") {
		shown = fmt.Sprintf("%s (%s)", name, name)
	} else {
		shown = fmt.Sprintf("%s (%s)", name, to.Host)
	}
	fmt.Fprintf(out, "The authenticity of host '%s' can't be established.\n", shown)
	fmt.Fprintf(out, "%s key fingerprint is %s.\n", kind, k.Fingerprint)
	fmt.Fprintf(out, "This key is not known by any other names.\n")
	fmt.Fprintf(out, "Are you sure you want to continue connecting (yes/no/[fingerprint])? ")
	for {
		answer, err := readLine(ctx, s.tty, true)
		if err != nil {
			fmt.Fprint(out, "\n")
			return errVerification
		}
		a := strings.TrimSpace(answer)
		switch {
		case strings.EqualFold(a, "yes"), a == k.Fingerprint:
		case strings.EqualFold(a, "no"):
			fmt.Fprintf(out, "%s\n", errVerification)
			return errVerification
		default:
			fmt.Fprint(out, "Please type 'yes', 'no' or the fingerprint: ")
			continue
		}
		break
	}
	if err := s.host.AddKnownHost(name, k); err != nil {
		fmt.Fprintf(out, "Failed to add the host to the list of known hosts (~/.ssh/known_hosts): %v\n", err)
		return nil
	}
	fmt.Fprintf(out, "Warning: Permanently added '%s' (%s) to the list of known hosts.\n", name, kind)
	return nil
}

// keyKind is a key type as ssh names it in its messages: ED25519, ECDSA, RSA.
func keyKind(t string) string {
	switch {
	case strings.Contains(t, "ed25519"):
		return "ED25519"
	case strings.HasPrefix(t, "ecdsa"):
		return "ECDSA"
	case strings.Contains(t, "rsa"):
		return "RSA"
	}
	return strings.ToUpper(t)
}

// printLoginError says why a login failed, as ssh would, and what to add for
// the device key.
func (s *Shell) printLoginError(err error, target string) {
	out := crlf{s.tty}
	var denied errDenied
	switch {
	case errors.Is(err, errVerification), errors.Is(err, context.Canceled):
	case errors.As(err, &denied):
		methods := denied.methods
		if len(methods) == 0 {
			methods = []string{"publickey"}
		}
		fmt.Fprintf(out, "%s: Permission denied (%s).\n", target, strings.Join(methods, ","))
		if line, _ := s.host.DeviceKey(); line != "" {
			fmt.Fprintf(out, "To log in with this app's key instead, add this line to ~/.ssh/authorized_keys there:\n%s\n", line)
		}
	default:
		fmt.Fprintf(out, "%v\n", err)
	}
}

// cmdSshCopyID is `ssh-copy-id [-f] [-i file] [-p port] [user@]host`: it logs
// in as ssh does and adds the device key's line to ~/.ssh/authorized_keys
// there, in OpenSSH's words. When the device key's file already gets in, it
// adds nothing, unless -f; the older WebCrypto key getting in still adds it.
func cmdSshCopyID(ctx context.Context, s *Shell, sio *stdio, args []string) int {
	const usage = "usage: ssh-copy-id [-f] [-i ~/.ssh/id_ed25519.pub] [-p port] [user@]host\n"
	force, port := false, 0
	pub := s.host.Home() + "/.ssh/id_ed25519.pub"
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch a := args[0]; {
		case a == "-f":
			force = true
			args = args[1:]
		case a == "-i" && len(args) > 1:
			if p := s.fs.abs(sio.dir, args[1]); p != pub && p != strings.TrimSuffix(pub, ".pub") {
				sio.errorf("ssh-copy-id: the app holds only its own key, ~/.ssh/id_ed25519\n")
				return 1
			}
			args = args[2:]
		case a == "-p" && len(args) > 1:
			n, err := strconv.Atoi(args[1])
			if err != nil || n <= 0 || n > 65535 {
				sio.errorf("ssh-copy-id: Bad port '%s'\n", args[1])
				return 1
			}
			port = n
			args = args[2:]
		default:
			sio.errorf(usage)
			return 1
		}
	}
	if len(args) != 1 {
		sio.errorf(usage)
		return 1
	}
	line, _ := s.host.DeviceKey()
	if line == "" {
		sio.errorf("ssh-copy-id: ERROR: this app has no device key yet\n")
		return 1
	}
	target := args[0]
	sio.errorf("ssh-copy-id: INFO: Source of key(s) to be installed: \"%s\"\n", pub)
	l, err := s.login(ctx, target, "", port)
	if err != nil {
		s.printLoginError(err, loginName(s, target, ""))
		return 1
	}
	defer l.client.Close()
	if l.byDeviceKey && !force {
		sio.errorf("ssh-copy-id: WARNING: All keys were skipped because they already exist on the remote system.\n\t\t(if you think this is a mistake, you may want to use -f option)\n\n")
		return 0
	}
	quoted := "'" + strings.ReplaceAll(line, "'", `'\''`) + "'"
	script := "umask 077; mkdir -p ~/.ssh && { grep -qxF " + quoted + " ~/.ssh/authorized_keys 2>/dev/null || printf '%s\\n' " + quoted + " >> ~/.ssh/authorized_keys; }"
	e, err := l.client.Exec(ctx, script)
	if err == nil {
		e.CloseWrite()
		io.Copy(io.Discard, e)
		err = e.Wait()
	}
	if err != nil {
		sio.errorf("ssh-copy-id: ERROR: %v%s\n", err, suffix(e))
		return 1
	}
	again := fmt.Sprintf("ssh '%s@%s'", l.to.User, l.to.Host)
	if port > 0 {
		again = fmt.Sprintf("ssh -p '%d' '%s@%s'", port, l.to.User, l.to.Host)
	}
	sio.printf("\nNumber of key(s) added: 1\n\nNow try logging into the machine, with:   \"%s\"\nand check to make sure that only the key(s) you wanted were added.\n\n", again)
	return 0
}

func suffix(e *sshlink.Exec) string {
	if e == nil || strings.TrimSpace(e.Stderr()) == "" {
		return ""
	}
	return ": " + strings.TrimSpace(e.Stderr())
}

// cmdSsh is `ssh [-p port] [-l user] [user@]host [command...]`: an
// interactive session with a PTY when stdout is the terminal.
func cmdSsh(ctx context.Context, s *Shell, sio *stdio, args []string) int {
	user, port := "", 0
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		a := args[0]
		switch {
		case (a == "-p" || a == "-l") && len(args) > 1:
			if a == "-p" {
				n, err := strconv.Atoi(args[1])
				if err != nil || n <= 0 || n > 65535 {
					sio.errorf("ssh: Bad port '%s'\n", args[1])
					return 255
				}
				port = n
			} else {
				user = args[1]
			}
			args = args[2:]
		case a == "-t" || a == "-T" || a == "-q":
			args = args[1:]
		default:
			sio.errorf("usage: ssh [-p port] [-l user] [user@]host [command...]\n")
			return 255
		}
	}
	if len(args) == 0 {
		sio.errorf("usage: ssh [-p port] [-l user] [user@]host [command...]\n")
		return 255
	}
	target, command := args[0], strings.Join(args[1:], " ")
	l, err := s.login(ctx, target, user, port)
	if err != nil {
		s.printLoginError(err, loginName(s, target, user))
		return 255
	}
	defer l.client.Close()
	if !sio.terminal {
		return s.sshPlain(ctx, sio, l, command)
	}
	cols, rows := s.tty.Size()
	sess, err := l.client.Session(ctx, command, sshlink.Pty{Term: "xterm-256color", Cols: cols, Rows: rows})
	if err != nil {
		sio.errorf("ssh: %v\n", err)
		return 255
	}
	defer s.tty.enterRaw()()
	stop := s.tty.OnResize(func(c, r int) { sess.Resize(c, r) })
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); io.Copy(s.tty, sess.Stdout()) }()
		go func() { defer wg.Done(); io.Copy(s.tty, sess.Stderr()) }()
		wg.Wait()
	}()
	in, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		var b [4096]byte
		for {
			n, err := s.tty.ReadContext(in, b[:])
			if n > 0 {
				if _, werr := sess.Write(b[:n]); werr != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	err = sess.Wait()
	cancel()
	<-done
	status := exitStatus(err)
	if command == "" {
		fmt.Fprintf(s.tty, "Connection to %s closed.\r\n", l.to.Host)
	}
	return status
}

// sshPlain runs a command there with no PTY: stdin, stdout and stderr as they are.
func (s *Shell) sshPlain(ctx context.Context, sio *stdio, l *loginResult, command string) int {
	if command == "" {
		sio.errorf("Pseudo-terminal will not be allocated because stdin is not a terminal.\n")
	}
	e, err := l.client.Exec(ctx, command)
	if err != nil {
		sio.errorf("ssh: %v\n", err)
		return 255
	}
	go func() {
		io.Copy(e, readerCtx{ctx, sio.in})
		e.CloseWrite()
	}()
	io.Copy(sio.out, e)
	err = e.Wait()
	if st := e.Stderr(); st != "" {
		io.WriteString(sio.err, st)
	}
	return exitStatus(err)
}

func exitStatus(err error) int {
	var exit *ssh.ExitError
	switch {
	case err == nil:
		return 0
	case errors.As(err, &exit):
		return exit.ExitStatus()
	}
	return 255
}

func loginName(s *Shell, target, user string) string {
	if r, err := s.host.Resolve(target); err == nil {
		if user == "" {
			user = r.User
		}
		return user + "@" + r.Host
	}
	return target
}
