package shell

import "time"

// Xray is the app's Xray (go/xray; PLAN.md, *After M5: networks*), as the
// shell's `xray` command runs it: as a service, which `xray up` starts and
// the app starts again at its next start, until `xray down`.
type Xray interface {
	// Up starts Xray from config (read from path), stopping the one running.
	Up(path string, config []byte) (XrayStatus, error)
	// Down stops it, and it no longer starts with the app.
	Down() error
	Status() XrayStatus
	// Check reads a config as Up would, without starting it: its warnings.
	Check(config []byte) ([]string, error)
	// Run runs config in the foreground, not kept: until ctx ends.
	Run(path string, config []byte) (stop func(), err error)
	// Log is the last n lines of Xray's log; Follow calls f with each new one.
	Log(n int) []string
	Follow(f func(line string)) (stop func())
	Version() []string
}

// XrayStatus is what runs now.
type XrayStatus struct {
	Running  bool
	Config   string
	Since    time.Time
	Inbounds []XrayInbound
	Warnings []string
}

// XrayInbound is one inbound: its tag and protocol, where Xray listens
// (127.0.0.1:port; "" for a port range), and the loopback listener for
// ChromeOS ("listening", or why not; "" where there is none).
type XrayInbound struct {
	Tag, Protocol, Address, Listener string
}
