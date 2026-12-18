//go:build linux

package main

import (
	"encoding/binary"
	"io"
	"os/exec"
	"syscall"

	"github.com/creack/pty"
	"golang.org/x/crypto/ssh"
	"golang.org/x/sys/unix"
)

// ptyShell runs command (an interactive sh when empty) on a real PTY whose
// modes are the client's, as OpenSSH's sshd sets them from pty-req: a test
// sees what a machine's terminal does with the modes the client sent (-pty).
func ptyShell(ch ssh.Channel, command, dir string, env []string, modes string, cols, rows int) {
	cmd := exec.Command("sh", "-i")
	if command != "" {
		cmd = exec.Command("sh", "-c", command)
	}
	cmd.Env, cmd.Dir = append(env, "TERM=xterm-256color", "SHELL=/bin/sh"), dir
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		io.WriteString(ch.Stderr(), err.Error()+"\n")
		ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, 127))
		return
	}
	defer f.Close()
	if t, err := unix.IoctlGetTermios(int(f.Fd()), unix.TCGETS); err == nil {
		applyModes(t, []byte(modes))
		unix.IoctlSetTermios(int(f.Fd()), unix.TCSETS, t)
	}
	go io.Copy(f, ch)
	io.Copy(ch, f) // until the program and its children close the PTY
	status := 0
	if err := cmd.Wait(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			if ws, ok := exit.Sys().(syscall.WaitStatus); ok {
				status = ws.ExitStatus()
			}
		}
	}
	ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, uint32(status)))
}

// RFC 4254, 8: the encoded terminal modes, as OpenSSH's sshd applies them (ttymodes.c).
var (
	modeCC = map[byte]int{1: unix.VINTR, 2: unix.VQUIT, 3: unix.VERASE, 4: unix.VKILL, 5: unix.VEOF, 6: unix.VEOL, 7: unix.VEOL2,
		8: unix.VSTART, 9: unix.VSTOP, 10: unix.VSUSP, 12: unix.VREPRINT, 13: unix.VWERASE, 14: unix.VLNEXT, 18: unix.VDISCARD}
	modeI = map[byte]uint32{30: unix.IGNPAR, 31: unix.PARMRK, 32: unix.INPCK, 33: unix.ISTRIP, 34: unix.INLCR, 35: unix.IGNCR,
		36: unix.ICRNL, 37: unix.IUCLC, 38: unix.IXON, 39: unix.IXANY, 40: unix.IXOFF, 41: unix.IMAXBEL, 42: unix.IUTF8}
	modeL = map[byte]uint32{50: unix.ISIG, 51: unix.ICANON, 52: unix.XCASE, 53: unix.ECHO, 54: unix.ECHOE, 55: unix.ECHOK,
		56: unix.ECHONL, 57: unix.NOFLSH, 58: unix.TOSTOP, 59: unix.IEXTEN, 60: unix.ECHOCTL, 61: unix.ECHOKE, 62: unix.PENDIN}
	modeO = map[byte]uint32{70: unix.OPOST, 71: unix.OLCUC, 72: unix.ONLCR, 73: unix.OCRNL, 74: unix.ONOCR, 75: unix.ONLRET}
)

func applyModes(t *unix.Termios, b []byte) {
	set := func(flags *uint32, bit uint32, on bool) {
		if on {
			*flags |= bit
		} else {
			*flags &^= bit
		}
	}
	for len(b) >= 5 && b[0] != 0 && b[0] < 160 {
		op, v := b[0], binary.BigEndian.Uint32(b[1:5])
		b = b[5:]
		if i, ok := modeCC[op]; ok {
			t.Cc[i] = uint8(v)
		} else if bit, ok := modeI[op]; ok {
			set(&t.Iflag, bit, v != 0)
		} else if bit, ok := modeL[op]; ok {
			set(&t.Lflag, bit, v != 0)
		} else if bit, ok := modeO[op]; ok {
			set(&t.Oflag, bit, v != 0)
		}
	}
}
