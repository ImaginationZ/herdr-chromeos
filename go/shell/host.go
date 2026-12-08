// Package shell is This computer's shell in the app (docs/herdr-parity.md,
// deviation 2): a POSIX shell (mvdan.cc/sh's interpreter) whose commands all
// run in-process, with only what the Herdr app's connections need: `ssh`,
// `hc`, `ssh-keygen`, the basic file commands over the app's home, and a
// small editor. Its line editing and history are golang.org/x/term's.
//
// Everything outside the shell comes from a Host: the app's home, the
// in-app core, the network and the app's SSH settings (~/.ssh/config,
// known_hosts, the device key). In the app the Host is JavaScript
// (go/wasm); in tests it is Go.
package shell

import (
	"encoding/json"
	"fmt"
	"net"

	"github.com/ImaginationZ/herdr-chromeos/go/proxydial"
	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

// Resolved is where an ssh target leads, as ~/.ssh/config says.
type Resolved struct {
	Alias string `json:"alias"`
	Host  string `json:"host"`
	Port  int    `json:"port"`
	User  string `json:"user"`
	// Proxy is the Host's ProxyCommand, where it is the one form the app
	// takes (go/proxydial); nil for a direct connection.
	Proxy *proxydial.Proxy `json:"proxy,omitempty"`
}

// Address is host:port, with an IPv6 host in brackets, as the app keys its
// SSH connections (app/machine.ts addressOf).
func (r Resolved) Address() string {
	if containsColon(r.Host) {
		return fmt.Sprintf("[%s]:%d", r.Host, r.Port)
	}
	return fmt.Sprintf("%s:%d", r.Host, r.Port)
}

func containsColon(s string) bool {
	for _, c := range s {
		if c == ':' {
			return true
		}
	}
	return false
}

// Known is what ~/.ssh/known_hosts says of a host key: "known", "unknown",
// "changed" (with the key it has instead) or "revoked".
type Known struct {
	Status      string `json:"status"`
	Type        string `json:"type,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// RPCError is an error the in-app core answered with, as hc prints it.
type RPCError struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

func (e *RPCError) Error() string { return e.Message }

// Host is everything the shell reaches outside itself.
type Host interface {
	// Home is the app's home, /home/herdr-chromeos.
	Home() string
	// ReadFile reads a file of the app's home; ok is false when there is none.
	ReadFile(path string) (text string, ok bool, err error)
	// WriteFile writes a file of the app's home if it still holds expected
	// (nil: if there is none), as herdr-app's writeTextFile.
	WriteFile(path, text string, expected *string) error
	// Remove removes a file of the app's home.
	Remove(path string) error
	// Files lists every file of the app's home by absolute path; a path
	// ending in "/" is an empty folder.
	Files() ([]string, error)
	// Mkdir makes an empty folder.
	Mkdir(path string) error

	// Call is one call to the in-app core: its result, or an *RPCError.
	Call(method string, params any) (json.RawMessage, error)
	// UpdateMachine is `hc machine update` as the app does it (deviation 6).
	UpdateMachine(name string) (json.RawMessage, error)

	// Resolve resolves an ssh target with the app's ~/.ssh/config.
	Resolve(target string) (Resolved, error)
	// Dial opens a TCP connection (Direct Sockets, or the relay).
	Dial(host string, port int) (net.Conn, error)
	// KnownHost and AddKnownHost read and write ~/.ssh/known_hosts.
	KnownHost(name string, key sshlink.HostKey) (Known, error)
	AddKnownHost(name string, key sshlink.HostKey) error
	// Keys are what ssh offers, in order: the device key's file
	// (~/.ssh/id_ed25519) and keys held elsewhere (the older WebCrypto key).
	Keys() (privateKey []byte, signers []ssh.Signer, err error)
	// DeviceKey is the device key's authorized_keys line and fingerprint.
	DeviceKey() (line, fingerprint string)
	// Adopt hands a login a person typed to the in-app core: its lines to
	// that address ride it, as hc's ControlPersist=600 shared login.
	Adopt(address string, c *sshlink.Client)
	// Installer is the command that installs herdr-core on a machine.
	Installer() string
	// Tailnet is the app's own tailnet device; nil where there is none.
	Tailnet() Tailnet
	// WireGuard is the app's WireGuard tunnels; nil where there are none.
	WireGuard() WireGuard
	// Xray is the app's Xray; nil where there is none.
	Xray() Xray
}
