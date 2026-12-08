package shell

import "time"

// WireGuard is the app's WireGuard tunnels (go/wgquick; PLAN.md, *After M5:
// networks*). Once one is up, the app's ssh reaches an address inside its
// AllowedIPs through it, as a laptop running wg-quick does; the shell's
// `wg-quick` and `wg` commands bring tunnels up and down and show them.
type WireGuard interface {
	// Up brings a tunnel up from a wg-quick file's text; warn gets each
	// line of it the app reads but does not use.
	Up(name, path, text string, warn func(string)) error
	Down(name string) error
	Status() []WireGuardStatus
}

// WireGuardStatus is one tunnel, as `wg show` shows it.
type WireGuardStatus struct {
	Name, PublicKey string
	Addresses, DNS  []string
	Peers           []WireGuardPeer
}

// WireGuardPeer is one of its peers.
type WireGuardPeer struct {
	PublicKey     string
	PresharedKey  bool
	Endpoint      string
	AllowedIPs    []string
	LastHandshake time.Time // zero: none yet
	Rx, Tx        int64
	Keepalive     int
}
