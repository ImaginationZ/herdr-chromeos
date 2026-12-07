package shell

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"text/tabwriter"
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
}

const tailscaleUsage = `usage: tailscale <command> [flags]

  up [--auth-key=KEY] [--hostname=NAME] [--login-server=URL]
                  join the tailnet; this app's ssh then reaches its devices
  down            leave it for now (the device is kept)
  status          this device and the others
  ip [-4|-6] [NAME]
                  a device's tailnet addresses (this one's by default)
  logout          leave the tailnet and forget this device
`

func cmdTailscale(ctx context.Context, s *Shell, io *stdio, args []string) int {
	tn := s.host.Tailnet()
	if tn == nil {
		io.errorf("tailscale: this app has no tailnet here\n")
		return 1
	}
	if len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		io.printf("%s", tailscaleUsage)
		if len(args) == 0 {
			return 1
		}
		return 0
	}
	switch sub, rest := args[0], args[1:]; sub {
	case "up":
		return tailscaleUp(ctx, tn, io, rest)
	case "down":
		if len(rest) > 0 {
			io.errorf("usage: tailscale down\n")
			return 1
		}
		if err := tn.Down(); err != nil {
			io.errorf("tailscale down: %v\n", err)
			return 1
		}
		return 0
	case "logout":
		if len(rest) > 0 {
			io.errorf("usage: tailscale logout\n")
			return 1
		}
		if err := tn.Logout(ctx); err != nil {
			io.errorf("tailscale logout: %v\n", err)
			return 1
		}
		return 0
	case "status":
		if len(rest) > 0 {
			io.errorf("usage: tailscale status\n")
			return 1
		}
		return tailscaleStatus(tn.Status(), io)
	case "ip":
		return tailscaleIP(tn.Status(), io, rest)
	default:
		io.errorf("tailscale: unknown command %q\n%s", sub, tailscaleUsage)
		return 1
	}
}

// flagValue takes --name=value or --name value (one or two dashes), as the
// tailscale CLI's flag package does.
func flagValue(args []string, i int, names ...string) (value string, next int, ok bool) {
	a := strings.TrimLeft(args[i], "-")
	if a == args[i] {
		return "", i, false
	}
	for _, n := range names {
		if v, found := strings.CutPrefix(a, n+"="); found {
			return v, i, true
		}
		if a == n && i+1 < len(args) {
			return args[i+1], i + 1, true
		}
	}
	return "", i, false
}

func tailscaleUp(ctx context.Context, tn Tailnet, io *stdio, args []string) int {
	var o TailnetUp
	for i := 0; i < len(args); i++ {
		if v, n, ok := flagValue(args, i, "auth-key", "authkey"); ok {
			o.AuthKey, i = v, n
		} else if v, n, ok := flagValue(args, i, "hostname"); ok {
			o.Hostname, i = v, n
		} else if v, n, ok := flagValue(args, i, "login-server"); ok {
			o.LoginServer, i = v, n
		} else {
			io.errorf("tailscale up: unknown flag %q\nusage: tailscale up [--auth-key=KEY] [--hostname=NAME] [--login-server=URL]\n", args[i])
			return 1
		}
	}
	if strings.HasPrefix(o.AuthKey, "file:") {
		io.errorf("tailscale up: --auth-key=file: has no file to read here; give the key itself\n")
		return 1
	}
	asked := false
	err := tn.Up(ctx, o, func(url string) {
		if url == "" {
			io.printf("\nThis device waits for the tailnet's admin to approve it.\n\n")
			return
		}
		asked = true
		io.printf("\nTo authenticate, visit:\n\n\t%s\n\n", url)
	}, func(msg string) {
		io.errorf("tailscale up: still waiting (Ctrl-C stops): %s\n", msg)
	})
	if errors.Is(err, context.Canceled) {
		return 130
	}
	if err != nil {
		io.errorf("tailscale up: %v\n", err)
		return 1
	}
	if asked {
		io.printf("Success.\n")
	}
	return 0
}

func tailscaleStatus(st TailnetStatus, io *stdio) int {
	switch st.State {
	case "Running":
	case "Stopped":
		io.printf("Tailscale is stopped.\n")
		return 1
	case "NeedsLogin":
		io.printf("Logged out.\n")
		if st.AuthURL != "" {
			io.printf("\nLog in at: %s\n", st.AuthURL)
		}
		return 1
	case "NeedsMachineAuth":
		io.printf("Machine is not yet approved by tailnet admin.\n")
		return 1
	case "NoState":
		io.printf("Logged out.\n")
		return 1
	default:
		io.printf("Tailscale is %s.\n", strings.ToLower(st.State))
		return 1
	}
	w := tabwriter.NewWriter(io.out, 0, 0, 3, ' ', 0)
	row := func(p TailnetPeer, self bool) {
		ip := "-"
		if len(p.IPs) > 0 {
			ip = p.IPs[0]
		}
		state := "-"
		if !self && !p.Online {
			state = "offline"
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", ip, p.Name, p.User, p.OS, state)
	}
	row(st.Self, true)
	for _, p := range st.Peers {
		row(p, false)
	}
	w.Flush()
	return 0
}

func tailscaleIP(st TailnetStatus, io *stdio, args []string) int {
	want4, want6 := true, true
	name := ""
	for _, a := range args {
		switch {
		case a == "-4":
			want6 = false
		case a == "-6":
			want4 = false
		case strings.HasPrefix(a, "-") || name != "":
			io.errorf("usage: tailscale ip [-4|-6] [NAME]\n")
			return 1
		default:
			name = a
		}
	}
	if st.State != "Running" {
		io.errorf("tailscale ip: the tailnet is not up (tailscale up)\n")
		return 1
	}
	p := st.Self
	if name != "" {
		found := false
		for _, one := range append([]TailnetPeer{st.Self}, st.Peers...) {
			if strings.EqualFold(one.Name, name) || strings.EqualFold(one.DNS, strings.TrimSuffix(name, ".")) || contains(one.IPs, name) {
				p, found = one, true
				break
			}
		}
		if !found {
			io.errorf("tailscale ip: no device named %q in the tailnet\n", name)
			return 1
		}
	}
	for _, ip := range p.IPs {
		v4 := !strings.Contains(ip, ":")
		if (v4 && want4) || (!v4 && want6) {
			io.printf("%s\n", ip)
		}
	}
	return 0
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
