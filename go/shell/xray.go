//go:build herdr_xray

package shell

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"
)

// The xray command, in builds with Xray (scripts/variants.mjs).
var _ = component("xray", command{cmdXray, "this app's Xray, as a service: xray up|down|status|log|test|run|version"})

const xrayUsage = `usage: xray <command> [flags]

  up [-c FILE]    start Xray from FILE (default ~/.config/xray/config.json);
                  it starts again with the app until xray down
  down            stop it; it no longer starts with the app
  status          whether it runs, its config, and its inbounds
  log [-n N] [-f] its last N log lines (default 50); -f follows until Ctrl-C
  test -c FILE    check a config without starting it
  run -c FILE     run Xray here until Ctrl-C, not kept
  version         Xray's version
`

func cmdXray(ctx context.Context, s *Shell, io *stdio, args []string) int {
	x := s.host.Xray()
	if x == nil {
		io.errorf("xray: this app has no Xray here\n")
		return 1
	}
	if len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		io.printf("%s", xrayUsage)
		if len(args) == 0 {
			return 1
		}
		return 0
	}
	sub, rest := args[0], args[1:]
	none := func() bool {
		if len(rest) > 0 {
			io.errorf("usage: xray %s\n", sub)
			return false
		}
		return true
	}
	switch sub {
	case "up":
		path, text, ok := xrayConfig(s, io, "up", rest, true)
		if !ok {
			return 1
		}
		st, err := x.Up(path, []byte(text))
		if err != nil {
			io.errorf("xray up: %s: %v\n", s.fs.show(path), err)
			return 1
		}
		for _, w := range st.Warnings {
			io.errorf("xray up: %s\n", w)
		}
		xrayInbounds(io, st)
		return 0
	case "down":
		if !none() {
			return 1
		}
		if err := x.Down(); err != nil {
			io.errorf("xray down: %v\n", err)
			return 1
		}
		return 0
	case "status":
		if !none() {
			return 1
		}
		st := x.Status()
		if !st.Running {
			io.printf("Xray is not running.\n")
			return 3 // as systemctl status says a unit is not active
		}
		io.printf("Xray is running since %s, from %s.\n", st.Since.Format(time.TimeOnly), s.fs.show(st.Config))
		for _, w := range st.Warnings {
			io.printf("warning: %s\n", w)
		}
		xrayInbounds(io, st)
		return 0
	case "log":
		return xrayLog(ctx, x, io, rest)
	case "test":
		path, text, ok := xrayConfig(s, io, "test", rest, false)
		if !ok {
			return 1
		}
		warnings, err := x.Check([]byte(text))
		if err != nil {
			io.errorf("xray test: %s: %v\n", s.fs.show(path), err)
			return 1
		}
		for _, w := range warnings {
			io.errorf("xray test: %s\n", w)
		}
		io.printf("Configuration OK.\n")
		return 0
	case "run":
		path, text, ok := xrayConfig(s, io, "run", rest, false)
		if !ok {
			return 1
		}
		if x.Status().Running {
			io.errorf("xray run: Xray is up already (xray down first)\n")
			return 1
		}
		stopLog := x.Follow(func(line string) { io.printf("%s\n", line) })
		defer stopLog()
		stop, err := x.Run(path, []byte(text))
		if err != nil {
			io.errorf("xray run: %s: %v\n", s.fs.show(path), err)
			return 1
		}
		<-ctx.Done()
		stop()
		return 130
	case "version":
		if !none() {
			return 1
		}
		for _, l := range x.Version() {
			io.printf("%s\n", l)
		}
		return 0
	default:
		io.errorf("xray: unknown command %q\n%s", sub, xrayUsage)
		return 1
	}
}

// xrayConfig reads -c FILE (or -config, --config, with = or not); with
// optional, the default file when there is none.
func xrayConfig(s *Shell, io *stdio, sub string, args []string, optional bool) (path, text string, ok bool) {
	name := ""
	for i := 0; i < len(args); i++ {
		v, n, found := xrayFlag(args, i)
		if !found {
			io.errorf("xray %s: unknown flag %q\nusage: xray %s %s\n", sub, args[i], sub, map[bool]string{true: "[-c FILE]", false: "-c FILE"}[optional])
			return "", "", false
		}
		name, i = v, n
	}
	if name == "" && !optional {
		io.errorf("usage: xray %s -c FILE\n", sub)
		return "", "", false
	}
	if name == "" {
		name = "~/.config/xray/config.json"
	}
	path = s.fs.abs(io.dir, name)
	text, found, err := s.fs.read(path)
	if err != nil {
		io.errorf("xray %s: %s: %v\n", sub, name, err)
		return "", "", false
	}
	if !found {
		io.errorf("xray %s: %s: No such file or directory\n", sub, name)
		return "", "", false
	}
	return path, text, true
}

// xrayFlag takes -c FILE, -c=FILE, -config FILE or --config=FILE, as Xray's flag package does.
func xrayFlag(args []string, i int) (value string, next int, ok bool) {
	a := strings.TrimLeft(args[i], "-")
	if a == args[i] {
		return "", i, false
	}
	for _, n := range []string{"c", "config"} {
		if v, found := strings.CutPrefix(a, n+"="); found {
			return v, i, true
		}
		if a == n && i+1 < len(args) {
			return args[i+1], i + 1, true
		}
	}
	return "", i, false
}

// xrayInbounds lists the inbounds: what listens where, and for ChromeOS.
func xrayInbounds(io *stdio, st XrayStatus) {
	if len(st.Inbounds) == 0 {
		io.printf("No inbounds: nothing listens.\n")
		return
	}
	w := tabwriter.NewWriter(io.out, 0, 0, 3, ' ', 0)
	fmt.Fprintf(w, "INBOUND\tPROTOCOL\tLISTENS ON\tFOR CHROMEOS\n")
	for _, in := range st.Inbounds {
		tag := in.Tag
		if tag == "" {
			tag = "-"
		}
		addr := in.Address
		if addr == "" {
			addr = "(a port range)"
		}
		chromeos := "-"
		switch {
		case in.Listener == "listening":
			chromeos = "listening"
		case in.Listener != "":
			chromeos = "no: " + in.Listener
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", tag, in.Protocol, addr, chromeos)
	}
	w.Flush()
}

func xrayLog(ctx context.Context, x Xray, io *stdio, args []string) int {
	n, follow := 50, false
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "-f":
			follow = true
		case a == "-n" && i+1 < len(args):
			v, err := strconv.Atoi(args[i+1])
			if err != nil || v < 1 {
				io.errorf("xray log: -n %s: not a number of lines\n", args[i+1])
				return 1
			}
			n, i = v, i+1
		case strings.HasPrefix(a, "-n"):
			v, err := strconv.Atoi(a[2:])
			if err != nil || v < 1 {
				io.errorf("xray log: %s: not a number of lines\n", a)
				return 1
			}
			n = v
		default:
			io.errorf("usage: xray log [-n N] [-f]\n")
			return 1
		}
	}
	for _, l := range x.Log(n) {
		io.printf("%s\n", l)
	}
	if !follow {
		return 0
	}
	stop := x.Follow(func(line string) { io.printf("%s\n", line) })
	<-ctx.Done()
	stop()
	return 130
}
