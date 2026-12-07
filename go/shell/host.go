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
	"errors"
	"fmt"
	"io/fs"
	"net"

	"github.com/ImaginationZ/herdr-chromeos/go/sshlink"
	"golang.org/x/crypto/ssh"
)

// Resolved is where an ssh target leads, as ~/.ssh/config says.
type Resolved struct {
	Alias string `json:"alias"`
	Host  string `json:"host"`
	Port  int    `json:"port"`
	User  string `json:"user"`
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
	// Signer is the device key; DeviceKey its authorized_keys line and fingerprint.
	Signer() ssh.Signer
	DeviceKey() (line, fingerprint string)
	// Adopt hands a login a person typed to the in-app core: its lines to
	// that address ride it, as hc's ControlPersist=600 shared login.
	Adopt(address string, c *sshlink.Client)
	// Installer is the command that installs herdr-core on a machine.
	Installer() string
	// Mounts is the folders picked in ChromeOS, at /mnt; nil where there are none to pick.
	Mounts() Mounts
	// Tailnet is the app's own tailnet device; nil where there is none.
	Tailnet() Tailnet
}

// MountRoot is where the folders picked in ChromeOS's picker are mounted:
// /mnt/<name>, each a folder (or a file) the person chose (PLAN.md, *After
// M5: ChromeOS's own files in This computer*).
const MountRoot = "/mnt"

// Mount is one folder or file picked in ChromeOS, at /mnt/<Name>.
type Mount struct {
	Name string `json:"name"`
	// Label is the picked folder's own name in ChromeOS's files.
	Label string `json:"label"`
	Dir   bool   `json:"dir"`
	// Access is "granted", "prompt" (Chrome asks again), "denied" or "gone"
	// (the folder is no longer in ChromeOS's files).
	Access string `json:"access"`
}

// Entry is a file or folder in a mount.
type Entry struct {
	Name string
	Dir  bool
	Size int64
}

// What a mount's calls fail with, besides fs.ErrNotExist and fs.ErrExist.
var (
	// ErrRevoked: Chrome no longer lets the app at the folder.
	ErrRevoked = errors.New("permission to the folder was revoked")
	// ErrGone: the picked folder was deleted or moved in ChromeOS's files.
	ErrGone = errors.New("the folder is no longer in ChromeOS's files")
	// ErrCancelled: the person closed the picker.
	ErrCancelled = errors.New("no folder picked")
	ErrIsDir     = errors.New("Is a directory")
	ErrNotDir    = errors.New("Not a directory")
	ErrNotEmpty  = errors.New("Directory not empty")
	// ErrCrossMount: a rename that cannot be done in place; the shell copies instead.
	ErrCrossMount = errors.New("cannot move in place")
)

// Mounts is the folders picked in ChromeOS's picker (File System Access),
// each mounted at /mnt/<name>. Paths are absolute (/mnt/<name>/...). File
// contents are bytes in a string. Every call that reaches a folder checks
// its permission, and asks Chrome for it again where the person can answer.
type Mounts interface {
	// List is every mount, in name order.
	List() ([]Mount, error)
	// Pick opens ChromeOS's folder picker and mounts the folder at
	// /mnt/<name> ("": the folder's own name, made unique).
	Pick(name string) (Mount, error)
	// Allow asks Chrome again for a mount's permission.
	Allow(name string) (Mount, error)
	// Unmount forgets a mount; the folder itself stays.
	Unmount(name string) error
	Stat(path string) (Entry, error)
	ReadDir(path string) ([]Entry, error)
	ReadFile(path string) (string, error)
	// WriteFile replaces a file whole if it still holds expected (nil: if
	// there is none), as the home's WriteFile.
	WriteFile(path, data string, expected *string) error
	// Remove removes a file, or a folder (recursive: with what is in it).
	Remove(path string, recursive bool) error
	Mkdir(path string) error
	// Rename moves a file within one mount; ErrCrossMount where it cannot.
	Rename(from, to string) error
}

// osError is an error worded as the C library words it, that is also the
// io/fs error it stands for.
type osError struct {
	text string
	is   error
}

func (e osError) Error() string { return e.text }
func (e osError) Unwrap() error { return e.is }

// ErrNoEntry and ErrEntryExists are what a mount's calls fail with for a
// path that is not there, or one that is.
var (
	ErrNoEntry     error = osError{"No such file or directory", fs.ErrNotExist}
	ErrEntryExists error = osError{"File exists", fs.ErrExist}
)
