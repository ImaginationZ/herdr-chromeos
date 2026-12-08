//go:build herdr_wireguard

package shell

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/wgquick"
)

// fakeWireGuard keeps tunnels in memory, from the files as wgquick reads them.
type fakeWireGuard struct {
	mu    sync.Mutex
	up    []WireGuardStatus
	paths []string
}

func (f *fakeWireGuard) Up(name, path, text string, warn func(string)) error {
	c, err := wgquick.Parse(text, warn)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, st := range f.up {
		if st.Name == name {
			return fmt.Errorf("`%s' already exists", name)
		}
	}
	st := WireGuardStatus{Name: name, PublicKey: c.PrivateKey.PublicKey().String()}
	for _, a := range c.Addresses {
		st.Addresses = append(st.Addresses, a.String())
	}
	for _, d := range c.DNS {
		st.DNS = append(st.DNS, d.String())
	}
	for _, p := range c.Peers {
		wp := WireGuardPeer{PublicKey: p.PublicKey.String(), PresharedKey: p.PresharedKey != nil, Endpoint: p.Endpoint, Keepalive: p.Keepalive,
			LastHandshake: time.Now().Add(-65 * time.Second), Rx: 1500, Tx: 3 << 20}
		for _, a := range p.AllowedIPs {
			wp.AllowedIPs = append(wp.AllowedIPs, a.String())
		}
		st.Peers = append(st.Peers, wp)
	}
	f.up = append(f.up, st)
	f.paths = append(f.paths, path)
	return nil
}

func (f *fakeWireGuard) Down(name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, st := range f.up {
		if st.Name == name {
			f.up = append(f.up[:i], f.up[i+1:]...)
			return nil
		}
	}
	return errors.New("`" + name + "' is not a WireGuard interface")
}

func (f *fakeWireGuard) Status() []WireGuardStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]WireGuardStatus(nil), f.up...)
}

func TestWireGuard(t *testing.T) {
	h := newHost(t)
	wg := &fakeWireGuard{}
	h.wg = wg
	peer, _ := wgquick.GenKey()
	r := run(t, h)
	r.wait("\x1b[0m $ ")

	// A key made in the app, its public half for the peer's config.
	r.typed("mkdir -p ~/.config/wireguard; wg genkey > ~/.config/wireguard/wg0.key; wg pubkey < ~/.config/wireguard/wg0.key > ~/pub; echo $?\r")
	r.wait("0\r\n")
	priv, ok, _ := h.ReadFile(home + "/.config/wireguard/wg0.key")
	pub, _, _ := h.ReadFile(home + "/pub")
	k, err := wgquick.ParseKey(priv)
	if !ok || err != nil || k.PublicKey().String()+"\n" != pub {
		t.Fatalf("genkey %q (%v), pubkey %q", priv, err, pub)
	}
	r.typed("echo nonsense | wg pubkey\r")
	r.wait("wg: Key is not the correct length or format\r\n")

	conf := fmt.Sprintf("[Interface]\nPrivateKey = %s\nAddress = 10.9.0.2/32\nDNS = 10.9.0.1\nPostUp = iptables -A x\n\n[Peer]\nPublicKey = %s\nPresharedKey = %s\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 10.9.0.0/24, 10.10.0.0/16\nPersistentKeepalive = 25\n", strings.TrimSpace(priv), peer.PublicKey(), peer)
	h.WriteFile(home+"/.config/wireguard/wg0.conf", conf, nil)
	h.WriteFile(home+"/vpn/office.conf", strings.Replace(conf, "10.9.0.2/32", "10.20.0.2/32", 1), nil)

	r.typed("wg-quick up wg0\r")
	r.wait("wg-quick: Warning: line 5: PostUp is ignored here: the app has no routing tables or hooks of its own\r\n")
	r.wait("[#] wg0 up: address 10.9.0.2/32\r\n[#] the app's ssh to 10.9.0.0/24, 10.10.0.0/16 goes through wg0\r\n[#] the app's ssh resolves names with 10.9.0.1, through wg0\r\n")
	r.typed("wg-quick up wg0\r")
	r.wait("wg-quick: `wg0' already exists\r\n")
	r.typed("cd vpn; wg-quick up ./office.conf; cd\r")
	r.wait("[#] office up: address 10.20.0.2/32\r\n")
	r.typed("wg-quick up nothere; wg-quick up bad/name.txt; wg-quick sideways wg0\r")
	r.wait("wg-quick: `~/.config/wireguard/nothere.conf' does not exist\r\n")
	r.wait("wg-quick: the config file must be a valid interface name, followed by .conf\r\n")
	r.wait("Usage: wg-quick [ up | down ] [ CONFIG_FILE | INTERFACE ]\r\n")

	r.typed("wg show wg0\r")
	r.wait(fmt.Sprintf("interface: wg0\r\n  public key: %s\r\n  private key: (hidden)\r\n\r\npeer: %s\r\n  preshared key: (hidden)\r\n  endpoint: 192.0.2.1:51820\r\n  allowed ips: 10.9.0.0/24, 10.10.0.0/16\r\n  latest handshake: 1 minute, 5 seconds ago\r\n  transfer: 1.46 KiB received, 3.00 MiB sent\r\n  persistent keepalive: every 25 seconds\r\n",
		strings.TrimSpace(pub), peer.PublicKey()))
	r.typed("wg show interfaces; wg show all public-key\r")
	r.wait(fmt.Sprintf("wg0 office\r\nwg0\t%s\r\noffice\t%s\r\n", strings.TrimSpace(pub), strings.TrimSpace(pub)))
	r.typed("wg\r")
	r.wait("persistent keepalive: every 25 seconds\r\n\r\ninterface: office\r\n")
	if strings.Contains(r.out.String(), strings.TrimSpace(priv)) {
		t.Fatal("a private key on the screen")
	}

	r.typed("wg-quick down office; wg-quick down ~/vpn/office.conf; wg show interfaces\r")
	r.wait("[#] office down\r\nwg-quick: `office' is not a WireGuard interface\r\nwg0\r\n")
	r.typed("wg show office\r")
	r.wait("Unable to access interface: No such device\r\n")
	r.typed("wg bogus\r")
	r.wait("wg: Invalid subcommand: `bogus'\r\n")

	wg.mu.Lock()
	defer wg.mu.Unlock()
	if fmt.Sprint(wg.paths) != "["+home+"/.config/wireguard/wg0.conf "+home+"/vpn/office.conf]" {
		t.Fatalf("paths: %v", wg.paths)
	}
}

func TestWireGuardNone(t *testing.T) {
	r := run(t, newHost(t))
	r.wait("\x1b[0m $ ")
	r.typed("wg-quick up wg0; wg show; wg genkey | wc -c\r")
	r.wait("wg-quick: this app has no WireGuard here\r\nwg: this app has no WireGuard here\r\n")
}

func TestWgFormat(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	for secs, want := range map[int64]string{0: "Now", 1: "1 second ago", 61: "1 minute, 1 second ago", 2*86400 + 3*3600: "2 days, 3 hours ago", 400 * 86400: "1 year, 35 days ago"} {
		if got := wgAgo(now, now.Add(-time.Duration(secs)*time.Second)); got != want {
			t.Errorf("%d s: %q, want %q", secs, got, want)
		}
	}
	for b, want := range map[int64]string{0: "0 B", 1023: "1023 B", 1024: "1.00 KiB", 5 << 20: "5.00 MiB", 3 << 30: "3.00 GiB", 2 << 40: "2.00 TiB"} {
		if got := wgBytes(b); got != want {
			t.Errorf("%d: %q, want %q", b, got, want)
		}
	}
}
