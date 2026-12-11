//go:build herdr_tailscale

package shell

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// fakeTailnet is the device in memory: a login URL first, then Running.
type fakeTailnet struct {
	mu     sync.Mutex
	state  string
	ups    []TailnetUp
	signIn chan struct{}
	pings  map[string]int
}

// Ping: devbox answers through DERP first, then directly over IPv6; pi only through DERP.
func (f *fakeTailnet) Ping(ctx context.Context, host string) (TailnetPing, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.pings == nil {
		f.pings = map[string]int{}
	}
	f.pings[host]++
	switch host {
	case "100.64.0.9":
		return TailnetPing{NodeIP: host, IsLocal: true}, nil
	case "devbox":
		if f.pings[host] == 1 {
			return TailnetPing{NodeName: "devbox", NodeIP: "100.64.0.2", DERP: "sfo", Latency: 25300 * time.Microsecond}, nil
		}
		return TailnetPing{NodeName: "devbox", NodeIP: "100.64.0.2", Endpoint: "[2001:db8::2]:41641", Latency: 3 * time.Millisecond}, nil
	case "pi":
		return TailnetPing{NodeName: "pi", NodeIP: "100.64.0.5", DERP: "sfo", Latency: 18 * time.Millisecond}, nil
	}
	return TailnetPing{}, errors.New(host + " is not a device of the tailnet")
}

func (f *fakeTailnet) Netcheck(context.Context) (TailnetNetReport, error) {
	return TailnetNetReport{
		Time: time.Date(2026, 12, 10, 23, 0, 0, 0, time.Local), UDP: true, IPv4: "203.0.113.7:34922", IPv6: "[2001:db8::7]:45062", IPv6Usable: true, OSHasIPv6: true,
		MappingVariesByDestIP: "false", NearestDERP: "San Francisco",
		Latency: []TailnetRegionLatency{{Code: "sfo", Name: "San Francisco", ID: 2, Latency: 12340 * time.Microsecond}, {Code: "lax", Name: "Los Angeles", ID: 7, Latency: 20 * time.Millisecond}},
	}, nil
}

func (f *fakeTailnet) Up(ctx context.Context, o TailnetUp, browse func(string), notice func(string)) error {
	f.mu.Lock()
	f.ups = append(f.ups, o)
	needs := f.state == "NoState"
	f.mu.Unlock()
	if needs && o.AuthKey == "" {
		notice("no answer yet")
		browse("https://login.example.invalid/a/1234")
		select {
		case <-f.signIn:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	f.mu.Lock()
	f.state = "Running"
	f.mu.Unlock()
	return nil
}
func (f *fakeTailnet) Down() error { f.mu.Lock(); f.state = "Stopped"; f.mu.Unlock(); return nil }
func (f *fakeTailnet) Logout(context.Context) error {
	f.mu.Lock()
	f.state = "NoState"
	f.mu.Unlock()
	return nil
}
func (f *fakeTailnet) Status() TailnetStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	return TailnetStatus{
		State: f.state,
		Self:  TailnetPeer{Name: "herdr-chromeos", DNS: "herdr-chromeos.tail1.ts.net", OS: "js", User: "tagged-devices", IPs: []string{"100.64.0.9", "fd7a:115c:a1e0::9"}},
		Peers: []TailnetPeer{
			{Name: "devbox", DNS: "devbox.tail1.ts.net", OS: "linux", User: "owner@", IPs: []string{"100.64.0.2", "fd7a:115c:a1e0::2"}, Online: true},
			{Name: "x1nano", DNS: "x1nano.tail1.ts.net", OS: "linux", User: "owner@", IPs: []string{"100.64.0.3"}},
			{Name: "nas", DNS: "nas.tail1.ts.net", OS: "linux", User: "owner@", IPs: []string{"100.64.0.4"}, Online: true, Active: true, CurAddr: "203.0.113.5:41641", Relay: "test"},
			{Name: "pi", DNS: "pi.tail1.ts.net", OS: "linux", User: "owner@", IPs: []string{"100.64.0.5"}, Online: true, Active: true, Relay: "test"},
		},
	}
}

func TestTailscale(t *testing.T) {
	h := newHost(t)
	tn := &fakeTailnet{state: "NoState", signIn: make(chan struct{})}
	h.tn = tn
	r := run(t, h)
	r.wait("\x1b[0m $ ")
	r.typed("tailscale status; tailscale ip\r")
	r.wait("Logged out.\r\ntailscale ip: the tailnet is not up (tailscale up)\r\n")
	r.typed("tailscale up --hostname herdr-dragonfly\r")
	r.wait("tailscale up: still waiting (Ctrl-C stops): no answer yet\r\n")
	r.wait("\r\nTo authenticate, visit:\r\n\r\n\thttps://login.example.invalid/a/1234\r\n\r\n")
	close(tn.signIn)
	r.wait("Success.\r\n")
	r.typed("tailscale status\r")
	r.wait("100.64.0.9   herdr-chromeos   tagged-devices   js      -\r\n100.64.0.2   devbox           owner@           linux   -\r\n100.64.0.3   x1nano           owner@           linux   offline\r\n" +
		"100.64.0.4   nas              owner@           linux   active; direct 203.0.113.5:41641\r\n100.64.0.5   pi               owner@           linux   active; relay \"test\"\r\n")
	r.typed("tailscale ip -4 devbox; tailscale ip -6; tailscale ip nowhere\r")
	r.wait("100.64.0.2\r\nfd7a:115c:a1e0::9\r\ntailscale ip: no device named \"nowhere\" in the tailnet\r\n")
	r.typed("tailscale down; tailscale status; tailscale up --auth-key=test-key --login-server=https://hs.example.invalid; echo $?\r")
	r.wait("Tailscale is stopped.\r\n0\r\n")
	r.typed("tailscale ping -c 3 devbox; echo $?\r")
	r.wait("pong from devbox (100.64.0.2) via DERP(sfo) in 25ms\r\npong from devbox (100.64.0.2) via [2001:db8::2]:41641 in 3ms\r\n0\r\n")
	r.typed("tailscale ping -c 2 pi; echo $?\r")
	r.wait("pong from pi (100.64.0.5) via DERP(sfo) in 18ms\r\npong from pi (100.64.0.5) via DERP(sfo) in 18ms\r\ndirect connection not established\r\n1\r\n")
	r.typed("tailscale ping --until-direct=false -c 1 pi; tailscale ping 100.64.0.9; tailscale ping nowhere; tailscale ping\r")
	r.wait("pong from pi (100.64.0.5) via DERP(sfo) in 18ms\r\n100.64.0.9 is local Tailscale IP\r\ntailscale ping: nowhere is not a device of the tailnet\r\nusage: tailscale ping")
	r.typed("tailscale netcheck\r")
	r.wait("\r\nReport:\r\n\t* Time: 2026-12-10 23:00:00")
	r.wait("\t* UDP: true\r\n\t* IPv4: yes, 203.0.113.7:34922\r\n\t* IPv6: yes, [2001:db8::7]:45062\r\n\t* MappingVariesByDestIP: false\r\n\t* PortMapping: \r\n" +
		"\t* Nearest DERP: San Francisco\r\n\t* DERP latency:\r\n\t\t- sfo: 12.3ms  (San Francisco)\r\n\t\t- lax: 20ms    (Los Angeles)\r\n")
	r.typed("tailscale bogus\r")
	r.wait("tailscale: unknown command \"bogus\"\r\nusage: tailscale <command> [flags]\r\n")
	r.typed("tailscale logout; tailscale status\r")
	r.wait("Logged out.\r\n")
	tn.mu.Lock()
	defer tn.mu.Unlock()
	if len(tn.ups) != 2 || tn.ups[0] != (TailnetUp{Hostname: "herdr-dragonfly"}) || tn.ups[1] != (TailnetUp{AuthKey: "test-key", LoginServer: "https://hs.example.invalid"}) {
		t.Fatalf("up got %+v", tn.ups)
	}
}

func TestTailscaleNone(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("tailscale status\r")
	r.wait("tailscale: this app has no tailnet here\r\n")
}
