//go:build herdr_tailscale

package shell

import (
	"context"
	"sync"
	"testing"
)

// fakeTailnet is the device in memory: a login URL first, then Running.
type fakeTailnet struct {
	mu     sync.Mutex
	state  string
	ups    []TailnetUp
	signIn chan struct{}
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
			{Name: "server", DNS: "server.tail1.ts.net", OS: "linux", User: "owner@", IPs: []string{"100.64.0.2", "fd7a:115c:a1e0::2"}, Online: true},
			{Name: "notebook", DNS: "notebook.tail1.ts.net", OS: "linux", User: "owner@", IPs: []string{"100.64.0.3"}},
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
	r.typed("tailscale up --hostname herdr-chromebook\r")
	r.wait("tailscale up: still waiting (Ctrl-C stops): no answer yet\r\n")
	r.wait("\r\nTo authenticate, visit:\r\n\r\n\thttps://login.example.invalid/a/1234\r\n\r\n")
	close(tn.signIn)
	r.wait("Success.\r\n")
	r.typed("tailscale status\r")
	r.wait("100.64.0.9   herdr-chromeos   tagged-devices   js      -\r\n100.64.0.2   server           owner@           linux   -\r\n100.64.0.3   notebook           owner@           linux   offline\r\n" +
		"100.64.0.4   nas              owner@           linux   active; direct 203.0.113.5:41641\r\n100.64.0.5   pi               owner@           linux   active; relay \"test\"\r\n")
	r.typed("tailscale ip -4 server; tailscale ip -6; tailscale ip nowhere\r")
	r.wait("100.64.0.2\r\nfd7a:115c:a1e0::9\r\ntailscale ip: no device named \"nowhere\" in the tailnet\r\n")
	r.typed("tailscale down; tailscale status; tailscale up --auth-key=test-key --login-server=https://hs.example.invalid; echo $?\r")
	r.wait("Tailscale is stopped.\r\n0\r\n")
	r.typed("tailscale bogus\r")
	r.wait("tailscale: unknown command \"bogus\"\r\nusage: tailscale <command> [flags]\r\n")
	r.typed("tailscale logout; tailscale status\r")
	r.wait("Logged out.\r\n")
	tn.mu.Lock()
	defer tn.mu.Unlock()
	if len(tn.ups) != 2 || tn.ups[0] != (TailnetUp{Hostname: "herdr-chromebook"}) || tn.ups[1] != (TailnetUp{AuthKey: "test-key", LoginServer: "https://hs.example.invalid"}) {
		t.Fatalf("up got %+v", tn.ups)
	}
}

func TestTailscaleNone(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("tailscale status\r")
	r.wait("tailscale: this app has no tailnet here\r\n")
}
