//go:build herdr_wireguard

package shell

import (
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/ImaginationZ/herdr-chromeos/go/wgquick"
)

// The wg-quick and wg commands, in builds with WireGuard (scripts/variants.mjs).
var (
	_ = component("wg-quick", command{cmdWgQuick, "WireGuard tunnels: wg-quick up|down NAME (~/.config/wireguard/NAME.conf)"})
	_ = component("wg", command{cmdWg, "WireGuard: wg show, wg genkey, wg genpsk, wg pubkey"})
)

const wgQuickUsage = `Usage: wg-quick [ up | down ] [ CONFIG_FILE | INTERFACE ]

  CONFIG_FILE is a wg-quick configuration file, whose filename is the
  interface name followed by '.conf'. Otherwise, INTERFACE is an interface
  name, with configuration found at ~/.config/wireguard/INTERFACE.conf.

  [Interface] takes PrivateKey, Address, DNS, MTU and ListenPort (ignored);
  [Peer] takes PublicKey, PresharedKey, Endpoint, AllowedIPs and
  PersistentKeepalive. Table, FwMark, SaveConfig and the PreUp, PostUp,
  PreDown and PostDown hooks are ignored.

  Here a tunnel carries the app's own ssh: an address inside a peer's
  AllowedIPs goes through it, and with DNS set, names are looked up there.
  Tunnels that are up come back when the app starts.
`

// wgConfig is wg-quick's CONFIG_FILE | INTERFACE: a name means
// ~/.config/wireguard/NAME.conf; a path names the interface by its file.
func wgConfig(s *Shell, dir, arg string) (name, path string, err error) {
	if wgquick.ValidName(arg) && !strings.HasSuffix(arg, ".conf") {
		return arg, s.host.Home() + "/.config/wireguard/" + arg + ".conf", nil
	}
	path = s.fs.abs(dir, arg)
	base := baseName(path)
	name, ok := strings.CutSuffix(base, ".conf")
	if !ok || !wgquick.ValidName(name) {
		return "", "", fmt.Errorf("the config file must be a valid interface name, followed by .conf")
	}
	return name, path, nil
}

func cmdWgQuick(_ context.Context, s *Shell, io *stdio, args []string) int {
	wg := s.host.WireGuard()
	if wg == nil {
		io.errorf("wg-quick: this app has no WireGuard here\n")
		return 1
	}
	if len(args) == 1 && (args[0] == "help" || args[0] == "-h" || args[0] == "--help") {
		io.printf("%s", wgQuickUsage)
		return 0
	}
	if len(args) != 2 || (args[0] != "up" && args[0] != "down") {
		io.errorf("%s", wgQuickUsage)
		return 1
	}
	name, path, err := wgConfig(s, io.dir, args[1])
	if err != nil {
		io.errorf("wg-quick: %v\n", err)
		return 1
	}
	if args[0] == "down" {
		if err := wg.Down(name); err != nil {
			io.errorf("wg-quick: %v\n", err)
			return 1
		}
		io.errorf("[#] %s down\n", name)
		return 0
	}
	text, ok, err := s.fs.read(path)
	if err != nil {
		io.errorf("wg-quick: %s: %v\n", s.fs.show(path), err)
		return 1
	}
	if !ok {
		io.errorf("wg-quick: `%s' does not exist\n", s.fs.show(path))
		return 1
	}
	if err := wg.Up(name, path, text, func(w string) { io.errorf("wg-quick: Warning: %s\n", w) }); err != nil {
		io.errorf("wg-quick: %v\n", err)
		return 1
	}
	for _, st := range wg.Status() {
		if st.Name != name {
			continue
		}
		io.errorf("[#] %s up: address %s\n", name, strings.Join(st.Addresses, ", "))
		var routes []string
		for _, p := range st.Peers {
			routes = append(routes, p.AllowedIPs...)
		}
		if len(routes) > 0 {
			io.errorf("[#] the app's ssh to %s goes through %s\n", strings.Join(routes, ", "), name)
		}
		if len(st.DNS) > 0 {
			io.errorf("[#] the app's ssh resolves names with %s, through %s\n", strings.Join(st.DNS, ", "), name)
		}
	}
	return 0
}

const wgUsage = `Usage: wg <cmd> [<args>]

Available subcommands:
  show: Shows the current configuration and device information
  genkey: Generates a new private key and writes it to stdout
  genpsk: Generates a new preshared key and writes it to stdout
  pubkey: Reads a private key from stdin and writes a public key to stdout
`

func cmdWg(ctx context.Context, s *Shell, io *stdio, args []string) int {
	if len(args) == 0 {
		args = []string{"show"}
	}
	switch sub, rest := args[0], args[1:]; sub {
	case "help", "-h", "--help":
		io.printf("%s", wgUsage)
		return 0
	case "genkey", "genpsk":
		if len(rest) > 0 {
			io.errorf("Usage: wg %s\n", sub)
			return 1
		}
		gen := wgquick.GenKey
		if sub == "genpsk" {
			gen = wgquick.GenPSK
		}
		k, err := gen()
		if err != nil {
			io.errorf("wg: %v\n", err)
			return 1
		}
		io.printf("%s\n", k)
		return 0
	case "pubkey":
		if len(rest) > 0 {
			io.errorf("Usage: wg pubkey\n")
			return 1
		}
		b, err := io2ReadAll(ctx, io)
		if err != nil {
			io.errorf("wg: %v\n", err)
			return 1
		}
		k, err := wgquick.ParseKey(string(b))
		if err != nil {
			io.errorf("wg: Key is not the correct length or format\n")
			return 1
		}
		io.printf("%s\n", k.PublicKey())
		return 0
	case "show":
		wg := s.host.WireGuard()
		if wg == nil {
			io.errorf("wg: this app has no WireGuard here\n")
			return 1
		}
		return wgShow(wg.Status(), io, rest)
	default:
		io.errorf("wg: Invalid subcommand: `%s'\n%s", sub, wgUsage)
		return 1
	}
}

func io2ReadAll(ctx context.Context, io2 *stdio) ([]byte, error) {
	return io.ReadAll(readerCtx{ctx, io2.in})
}

func wgShow(all []WireGuardStatus, io *stdio, args []string) int {
	if len(args) > 2 {
		io.errorf("Usage: wg show { <interface> | all | interfaces } [public-key]\n")
		return 1
	}
	which := "all"
	if len(args) > 0 {
		which = args[0]
	}
	if which == "interfaces" {
		names := make([]string, len(all))
		for i, st := range all {
			names[i] = st.Name
		}
		if len(names) > 0 {
			io.printf("%s\n", strings.Join(names, " "))
		}
		return 0
	}
	list := all
	if which != "all" {
		list = nil
		for _, st := range all {
			if st.Name == which {
				list = append(list, st)
			}
		}
		if len(list) == 0 {
			io.errorf("Unable to access interface: No such device\n")
			return 1
		}
	}
	if len(args) == 2 {
		if args[1] != "public-key" {
			io.errorf("Usage: wg show { <interface> | all | interfaces } [public-key]\n")
			return 1
		}
		for _, st := range list {
			if which == "all" {
				io.printf("%s\t%s\n", st.Name, st.PublicKey)
			} else {
				io.printf("%s\n", st.PublicKey)
			}
		}
		return 0
	}
	now := time.Now()
	for i, st := range list {
		if i > 0 {
			io.printf("\n")
		}
		io.printf("interface: %s\n  public key: %s\n  private key: (hidden)\n", st.Name, st.PublicKey)
		for _, p := range st.Peers {
			io.printf("\npeer: %s\n", p.PublicKey)
			if p.PresharedKey {
				io.printf("  preshared key: (hidden)\n")
			}
			if p.Endpoint != "" {
				io.printf("  endpoint: %s\n", p.Endpoint)
			}
			allowed := "(none)"
			if len(p.AllowedIPs) > 0 {
				allowed = strings.Join(p.AllowedIPs, ", ")
			}
			io.printf("  allowed ips: %s\n", allowed)
			if !p.LastHandshake.IsZero() {
				io.printf("  latest handshake: %s\n", wgAgo(now, p.LastHandshake))
			}
			if p.Rx > 0 || p.Tx > 0 {
				io.printf("  transfer: %s received, %s sent\n", wgBytes(p.Rx), wgBytes(p.Tx))
			}
			if p.Keepalive > 0 {
				io.printf("  persistent keepalive: every %s\n", wgDuration(int64(p.Keepalive)))
			}
		}
	}
	return 0
}

// wgDuration is wg's pretty_time: "1 minute, 5 seconds".
func wgDuration(secs int64) string {
	var parts []string
	for _, u := range []struct {
		n    int64
		name string
	}{{365 * 24 * 3600, "year"}, {24 * 3600, "day"}, {3600, "hour"}, {60, "minute"}, {1, "second"}} {
		if v := secs / u.n; v > 0 {
			secs -= v * u.n
			s := ""
			if v != 1 {
				s = "s"
			}
			parts = append(parts, fmt.Sprintf("%d %s%s", v, u.name, s))
		}
	}
	return strings.Join(parts, ", ")
}

// wgAgo is wg's ago: "Now", or the time since followed by "ago".
func wgAgo(now, t time.Time) string {
	d := now.Unix() - t.Unix()
	switch {
	case d == 0:
		return "Now"
	case d < 0:
		return "(System clock wound backward; connection problems may ensue.)"
	}
	return wgDuration(d) + " ago"
}

// wgBytes is wg's bytes: B, then KiB, MiB, GiB and TiB with two decimals.
func wgBytes(b int64) string {
	switch {
	case b < 1<<10:
		return fmt.Sprintf("%d B", b)
	case b < 1<<20:
		return fmt.Sprintf("%.2f KiB", float64(b)/(1<<10))
	case b < 1<<30:
		return fmt.Sprintf("%.2f MiB", float64(b)/(1<<20))
	case b < 1<<40:
		return fmt.Sprintf("%.2f GiB", float64(b)/(1<<30))
	}
	return fmt.Sprintf("%.2f TiB", float64(b)/(1<<40))
}
