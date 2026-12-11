//go:build herdr_tailscale

package shell

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"
)

// The tailscale command, in builds with Tailscale (scripts/variants.mjs).
var _ = component("tailscale", command{cmdTailscale, "this app's own tailnet device: tailscale up|down|status|ip|ping|netcheck|logout"})

const tailscaleUsage = `usage: tailscale <command> [flags]

  up [--auth-key=KEY] [--hostname=NAME] [--login-server=URL]
                  join the tailnet; this app's ssh then reaches its devices
  down            leave it for now (the device is kept)
  status          this device and the others
  ip [-4|-6] [NAME]
                  a device's tailnet addresses (this one's by default)
  ping [-c N] [--until-direct=false] [--timeout=5s] NAME|IP
                  ping a device over the tailnet, and the path: direct or DERP
  netcheck        what this device's own sockets find of the network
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
	case "ping":
		return tailscalePing(ctx, tn, io, rest)
	case "netcheck":
		if len(rest) > 0 {
			io.errorf("usage: tailscale netcheck\n")
			return 1
		}
		return tailscaleNetcheck(ctx, tn, io)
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
		// As tailscale status shows a peer: offline; active, and how (direct or through DERP); or idle.
		state := "-"
		switch {
		case self:
		case !p.Online:
			state = "offline"
		case p.Active && p.CurAddr != "":
			state = "active; direct " + p.CurAddr
		case p.Active && p.Relay != "":
			state = fmt.Sprintf("active; relay %q", p.Relay)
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

const pingUsage = "usage: tailscale ping [-c N] [--until-direct=false] [--timeout=5s] <hostname-or-IP>\n"

// tailscalePing is the tailscale CLI's ping (cmd/tailscale/cli/ping.go): up
// to -c disco pings, one a second, each line the path it answered through;
// with --until-direct (the default) it stops at the first direct one, and
// fails if none was direct.
func tailscalePing(ctx context.Context, tn Tailnet, io *stdio, args []string) int {
	num, untilDirect, timeout := 10, true, 5*time.Second
	host := ""
	for i := 0; i < len(args); i++ {
		if v, n, ok := flagValue(args, i, "c"); ok {
			c, err := strconv.Atoi(v)
			if err != nil || c < 0 {
				io.errorf("tailscale ping: -c %q is not a count\n%s", v, pingUsage)
				return 1
			}
			num, i = c, n
		} else if v, n, ok := flagValue(args, i, "timeout"); ok {
			d, err := time.ParseDuration(v)
			if err != nil || d <= 0 {
				io.errorf("tailscale ping: --timeout %q is not a duration\n%s", v, pingUsage)
				return 1
			}
			timeout, i = d, n
		} else if a := strings.TrimLeft(args[i], "-"); a != args[i] && (a == "until-direct" || strings.HasPrefix(a, "until-direct=")) {
			v := "true"
			if _, after, found := strings.Cut(a, "="); found {
				v = after
			}
			b, err := strconv.ParseBool(v)
			if err != nil {
				io.errorf("tailscale ping: --until-direct=%q\n%s", v, pingUsage)
				return 1
			}
			untilDirect = b
		} else if strings.HasPrefix(args[i], "-") || host != "" {
			io.errorf("%s", pingUsage)
			return 1
		} else {
			host = args[i]
		}
	}
	if host == "" {
		io.errorf("%s", pingUsage)
		return 1
	}
	if st := tn.Status(); st.State != "Running" && st.State != "Starting" {
		return tailscaleStatus(st, io)
	}
	anyPong := false
	for n := 1; ; n++ {
		pctx, cancel := context.WithTimeout(ctx, timeout)
		pr, err := tn.Ping(pctx, host)
		cancel()
		if ctx.Err() != nil {
			return 130
		}
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			io.printf("ping %q timed out\n", host)
			if n == num {
				if !anyPong {
					io.errorf("no reply\n")
					return 1
				}
				return 0
			}
			continue
		case err != nil:
			io.errorf("tailscale ping: %v\n", err)
			return 1
		case pr.IsLocal:
			io.printf("%s is local Tailscale IP\n", pr.NodeIP)
			return 0
		case pr.Err != "":
			io.errorf("%s\n", pr.Err)
			return 1
		}
		anyPong = true
		via := pr.Endpoint
		if pr.DERP != "" {
			via = fmt.Sprintf("DERP(%s)", pr.DERP)
		}
		if via == "" {
			via = "disco"
		}
		io.printf("pong from %s (%s) via %s in %v\n", pr.NodeName, pr.NodeIP, via, pr.Latency.Round(time.Millisecond))
		if pr.Endpoint != "" && untilDirect {
			return 0
		}
		if n == num {
			if untilDirect {
				io.errorf("direct connection not established\n")
				return 1
			}
			return 0
		}
		select {
		case <-ctx.Done():
			return 130
		case <-time.After(time.Second):
		}
	}
}

// tailscaleNetcheck prints the report as the tailscale CLI's netcheck does
// (cmd/tailscale/cli/netcheck.go), from the device's own sockets: no port
// mapping here (Chrome opens none), so that line is always empty.
func tailscaleNetcheck(ctx context.Context, tn Tailnet, io *stdio) int {
	if st := tn.Status(); st.State != "Running" && st.State != "Starting" {
		return tailscaleStatus(st, io)
	}
	r, err := tn.Netcheck(ctx)
	if ctx.Err() != nil {
		return 130
	}
	if err != nil {
		io.errorf("tailscale netcheck: %v\n", err)
		return 1
	}
	io.printf("\nReport:\n")
	io.printf("\t* Time: %v\n", r.Time.Local().Format("2006-01-02 15:04:05.999999999 MST"))
	io.printf("\t* UDP: %v\n", r.UDP)
	if r.IPv4 != "" {
		io.printf("\t* IPv4: yes, %s\n", r.IPv4)
	} else {
		io.printf("\t* IPv4: (no addr found)\n")
	}
	switch {
	case r.IPv6 != "":
		io.printf("\t* IPv6: yes, %s\n", r.IPv6)
	case r.IPv6Usable:
		io.printf("\t* IPv6: (no addr found)\n")
	case r.OSHasIPv6:
		io.printf("\t* IPv6: no, but OS has support\n")
	default:
		io.printf("\t* IPv6: no, unavailable in OS\n")
	}
	io.printf("\t* MappingVariesByDestIP: %s\n", r.MappingVariesByDestIP)
	io.printf("\t* PortMapping: \n")
	if len(r.Latency) == 0 {
		io.printf("\t* Nearest DERP: unknown (no response to latency probes)\n")
		return 0
	}
	if r.NearestDERP == "" {
		io.printf("\t* Nearest DERP: [none]\n")
	} else {
		io.printf("\t* Nearest DERP: %s\n", r.NearestDERP)
	}
	io.printf("\t* DERP latency:\n")
	for _, l := range r.Latency {
		io.printf("\t\t- %3s: %-7s (%s)\n", l.Code, l.Latency.Round(time.Millisecond/10), l.Name)
	}
	return 0
}
