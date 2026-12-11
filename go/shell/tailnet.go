package shell

import (
	"context"
	"time"
)

// Tailnet is the app's own tailnet device (go/tailnet; PLAN.md, *After M5:
// networks*). Once it is up, the app's ssh reaches a tailnet address or a
// MagicDNS name through it, as a laptop running Tailscale does; the shell's
// `tailscale` command brings it up and down.
type Tailnet interface {
	// Up returns once the device is in the tailnet; browse gets each URL to
	// sign in at ("" while the tailnet's admin has to approve the device),
	// notice what keeps it waiting, once, when it waits long.
	Up(ctx context.Context, o TailnetUp, browse func(url string), notice func(msg string)) error
	Down() error
	Logout(ctx context.Context) error
	Status() TailnetStatus
	// Ping sends one disco ping to host and says which path answered.
	Ping(ctx context.Context, host string) (TailnetPing, error)
	// Netcheck runs a netcheck over the device's own sockets.
	Netcheck(ctx context.Context) (TailnetNetReport, error)
}

// TailnetPing is one ping's answer (go/tailnet's PingResult).
type TailnetPing struct {
	NodeName, NodeIP string
	Endpoint         string // ip:port when direct
	DERP             string // the region's code when through DERP
	Latency          time.Duration
	IsLocal          bool
	Err              string
}

// TailnetNetReport is a netcheck's report (go/tailnet's NetReport).
type TailnetNetReport struct {
	Time                  time.Time
	UDP                   bool
	IPv4, IPv6            string
	IPv6Usable, OSHasIPv6 bool
	MappingVariesByDestIP string
	NearestDERP           string
	Latency               []TailnetRegionLatency
}

// TailnetRegionLatency is one DERP region's latency.
type TailnetRegionLatency struct {
	Code, Name string
	ID         int
	Latency    time.Duration
}

// TailnetUp is what `tailscale up` sets.
type TailnetUp struct {
	AuthKey, Hostname, LoginServer string
}

// TailnetStatus is the device and its peers.
type TailnetStatus struct {
	State   string // NoState, NeedsLogin, NeedsMachineAuth, Starting, Running, Stopped
	AuthURL string
	Self    TailnetPeer
	Peers   []TailnetPeer
}

// TailnetPeer is one device of the tailnet.
type TailnetPeer struct {
	Name, DNS, OS, User string
	IPs                 []string
	Online              bool
	// Active: traffic went to the peer lately, directly to CurAddr (an
	// ip:port) or, with no CurAddr, through Relay (a DERP region's code).
	Active         bool
	CurAddr, Relay string
}
