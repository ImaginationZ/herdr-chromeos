package shell

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// cmdHc is hc (herdr-core's CLI) for the in-app core: the verbs the Herdr
// app's connections need, printed as hc prints them (herdr-core
// crates/herdr-core/src/cli/machine.rs, cli/output.rs at 0b968a2f4218).
// `machine add` and `machine login` log in here first, as hc does at a
// terminal, and hand that login to the in-app core (Host.Adopt), as hc's
// ControlPersist=600 shared login.
func cmdHc(ctx context.Context, s *Shell, sio *stdio, args []string) int {
	jsonOut := false
	var rest []string
	for _, a := range args {
		if a == "--json" {
			jsonOut = true
		} else {
			rest = append(rest, a)
		}
	}
	h := &hcRun{ctx: ctx, s: s, io: sio, json: jsonOut}
	if len(rest) == 0 || rest[0] == "--help" || rest[0] == "-h" || rest[0] == "help" {
		h.usage()
		return 0
	}
	var out any
	var human string
	var err error
	switch rest[0] {
	case "machine":
		out, human, err = h.machine(rest[1:])
	case "label":
		out, human, err = h.label(rest[1:])
	case "ls":
		out, human, err = h.ls(rest[1:])
	default:
		err = &RPCError{Kind: "usage", Message: fmt.Sprintf("hc %s is not available in Herdr for ChromeOS", rest[0]), Hint: "hc here has machine add|login|ls|rm|rename|update, label and ls"}
	}
	if err != nil {
		return h.fail(err)
	}
	if jsonOut {
		b, _ := json.Marshal(out)
		sio.printf("%s\n", b)
	} else if human != "" {
		sio.printf("%s\n", human)
	}
	return 0
}

type hcRun struct {
	ctx  context.Context
	s    *Shell
	io   *stdio
	json bool
}

func (h *hcRun) usage() {
	h.io.printf("hc: the in-app core (herdr-core's protocol, run by the app)\n\n")
	h.io.printf("  hc machine add <ssh-target> [--name N] [--temp]  add a machine you reach with ssh\n")
	h.io.printf("  hc machine ls                                     list the machines added here\n")
	h.io.printf("  hc machine login <machine>                        log in again (a password or code)\n")
	h.io.printf("  hc machine update <machine>                       update hc there\n")
	h.io.printf("  hc machine rename <machine> <new name>            give a machine a new name here\n")
	h.io.printf("  hc machine rm <machine>                           forget a machine\n")
	h.io.printf("  hc label <terminal> key=value...                  label a terminal (key= removes one)\n")
	h.io.printf("  hc ls [--all]                                     list terminals\n")
	h.io.printf("\nEach takes --json.\n")
}

// fail prints an error as hc does: `error:` and `hint:` lines, or with
// --json one JSON line; the status is 1 (2 for usage).
func (h *hcRun) fail(err error) int {
	var r *RPCError
	if !errors.As(err, &r) {
		r = &RPCError{Kind: "internal", Message: err.Error()}
	}
	if h.json {
		b, _ := json.Marshal(map[string]any{"error": map[string]string{"kind": r.Kind, "message": r.Message, "hint": r.Hint}})
		h.io.errorf("%s\n", b)
	} else {
		h.io.errorf("error: %s\n", r.Message)
		if r.Hint != "" {
			h.io.errorf("hint: %s\n", r.Hint)
		}
	}
	if r.Kind == "usage" {
		return 2
	}
	return 1
}

func (h *hcRun) call(method string, params any) (map[string]any, error) {
	raw, err := h.s.host.Call(method, params)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func str(v any) string {
	s, _ := v.(string)
	return s
}

func usage(message string) error { return &RPCError{Kind: "usage", Message: message} }

func (h *hcRun) machine(args []string) (any, string, error) {
	if len(args) == 0 {
		return nil, "", usage("hc machine needs add, ls, login, update, rename or rm")
	}
	verb, args := args[0], args[1:]
	named := map[string]string{}
	var pos []string
	temp := false
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--name" && i+1 < len(args):
			named["name"] = args[i+1]
			i++
		case strings.HasPrefix(a, "--name="):
			named["name"] = strings.TrimPrefix(a, "--name=")
		case a == "--temp":
			temp = true
		case a == "--via" || a == "--session" || a == "--install":
			return nil, "", &RPCError{Kind: "invalid_params", Message: fmt.Sprintf("%s: this core reaches machines only through the app's links", a)}
		case strings.HasPrefix(a, "-"):
			return nil, "", usage(fmt.Sprintf("unexpected argument '%s'", a))
		default:
			pos = append(pos, a)
		}
	}
	need := func(n int, what string) error {
		if len(pos) != n {
			return usage(fmt.Sprintf("hc machine %s: %s", verb, what))
		}
		return nil
	}
	switch verb {
	case "ls":
		r, err := h.call("machine.list", map[string]any{})
		if err != nil {
			return nil, "", err
		}
		var rows []string
		for _, m := range list(r["machines"]) {
			logout := ""
			if m["keeps_running_after_logout"] == false {
				logout = "  ! stops at logout"
			}
			rows = append(rows, fmt.Sprintf("%-16s %s%s  \x1b[2m%s · hc %s\x1b[22m", str(m["name"]), lineState(m), logout, str(m["target"]), str(m["version"])))
		}
		if len(rows) == 0 {
			return r, "no machines yet: hc machine add <ssh-target>", nil
		}
		return r, strings.Join(rows, "\n"), nil
	case "add":
		if err := need(1, "give an ssh target: hc machine add vps"); err != nil {
			return nil, "", err
		}
		return h.add(pos[0], named["name"], temp)
	case "login":
		if err := need(1, "give a machine: hc machine login <machine>"); err != nil {
			return nil, "", err
		}
		return h.login(pos[0])
	case "update":
		if err := need(1, "give a machine: hc machine update <machine>"); err != nil {
			return nil, "", err
		}
		raw, err := h.s.host.UpdateMachine(pos[0])
		if err != nil {
			return nil, "", err
		}
		var r map[string]any
		json.Unmarshal(raw, &r)
		return r, fmt.Sprintf("%s now runs %s; its terminals kept running", pos[0], str(r["version"])), nil
	case "rename":
		if err := need(2, "give the machine and its new name"); err != nil {
			return nil, "", err
		}
		r, err := h.call("machine.rename", map[string]any{"machine": pos[0], "new_name": pos[1]})
		if err != nil {
			return nil, "", err
		}
		return r, fmt.Sprintf("%s is now %s", pos[0], str(r["name"])), nil
	case "rm":
		if err := need(1, "give a machine: hc machine rm <machine>"); err != nil {
			return nil, "", err
		}
		r, err := h.call("machine.rm", map[string]any{"machine": pos[0]})
		if err != nil {
			return nil, "", err
		}
		return r, fmt.Sprintf("forgot %s; its terminals keep running there", str(r["removed"])), nil
	}
	return nil, "", usage(fmt.Sprintf("unrecognized subcommand '%s'", verb))
}

func list(v any) []map[string]any {
	a, _ := v.([]any)
	out := make([]map[string]any, 0, len(a))
	for _, x := range a {
		if m, ok := x.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

// lineState is hc's line_state: "connected", "needs login for 3m: hc machine login m" …
func lineState(m map[string]any) string {
	since := ""
	if ms, ok := m["since_ms"].(float64); ok {
		ago := int64(time.Since(time.UnixMilli(int64(ms))).Seconds())
		if ago < 0 {
			ago = 0
		}
		switch {
		case ago < 60:
			since = fmt.Sprintf(" for %ds", ago)
		case ago < 3600:
			since = fmt.Sprintf(" for %dm", ago/60)
		default:
			since = fmt.Sprintf(" for %dh", ago/3600)
		}
	}
	why := ""
	if w := str(m["why"]); w != "" {
		why = " (" + w + ")"
	}
	switch state := str(m["state"]); state {
	case "needs_login":
		return fmt.Sprintf("needs login%s: hc machine login %s", since, str(m["name"]))
	case "needs_update":
		return fmt.Sprintf("needs an hc update: hc machine update %s", str(m["name"]))
	case "":
		return "?"
	default:
		return state + since + why
	}
}

// add is hc's `machine add` at a terminal: log in here first, so ssh can ask
// what it needs, then add over that login.
func (h *hcRun) add(target, name string, temp bool) (any, string, error) {
	l, err := h.s.login(h.ctx, target, "", 0)
	if err != nil {
		h.s.printLoginError(err, loginName(h.s, target, ""))
		return nil, "", &RPCError{Kind: "needs_login", Message: fmt.Sprintf("logging in to %s failed", target), Hint: "ssh said why, above"}
	}
	h.s.offerDeviceKey(h.ctx, l)
	h.s.host.Adopt(l.to.Address(), l.client)
	params := map[string]any{"target": target}
	if name != "" {
		params["name"] = name
	}
	if temp {
		params["temporary"] = true
	}
	m, err := h.call("machine.add", params)
	var r *RPCError
	if errors.As(err, &r) && (r.Kind == "hc_missing" || r.Kind == "incompatible") {
		what := "has no hc"
		if r.Kind == "incompatible" {
			what = "has an hc too old to talk to"
		}
		fmt.Fprintf(h.io.err, "%s %s. Install herdr-core there with its installer? [Y/n] ", target, what)
		answer, rerr := readLine(h.ctx, h.s.tty, true)
		if rerr != nil || strings.HasPrefix(strings.ToLower(strings.TrimSpace(answer)), "n") {
			return nil, "", err
		}
		if ierr := h.install(l); ierr != nil {
			return nil, "", ierr
		}
		m, err = h.call("machine.add", params)
	}
	if err != nil {
		return nil, "", err
	}
	human := fmt.Sprintf("added %s: %s answers, hc %s", str(m["name"]), str(m["target"]), str(m["version"]))
	if m["keeps_running_after_logout"] == false {
		user := str(m["logout_linger_user"])
		if user == "" {
			user = "<user>"
		}
		human += fmt.Sprintf("\nwarning: programs on %s stop when your last login there ends. To fix it, run this on %s once: sudo loginctl enable-linger -- %s", str(m["name"]), str(m["name"]), user)
	}
	return m, human, nil
}

// install runs herdr-core's own installer there, over the login (deviation 6).
func (h *hcRun) install(l *loginResult) error {
	e, err := l.client.Exec(h.ctx, h.s.host.Installer())
	if err != nil {
		return err
	}
	e.CloseWrite()
	io.Copy(h.io.err, e)
	if err := e.Wait(); err != nil {
		return &RPCError{Kind: "hc_missing", Message: fmt.Sprintf("installing herdr-core on %s failed: %v%s", l.to.Alias, err, suffix(e)), Hint: "install it there by hand, then add it again"}
	}
	return nil
}

// login is hc's `machine login`: log in here (a password or a code), hand
// the login to the in-app core, then reconnect the machine's line.
func (h *hcRun) login(name string) (any, string, error) {
	r, err := h.call("machine.list", map[string]any{})
	if err != nil {
		return nil, "", err
	}
	var found map[string]any
	for _, m := range list(r["machines"]) {
		if str(m["name"]) == name {
			found = m
		}
	}
	if found == nil {
		return nil, "", &RPCError{Kind: "machine_unknown", Message: fmt.Sprintf("unknown machine %q", name), Hint: "see `hc machine ls`"}
	}
	target := str(found["target"])
	l, err := h.s.login(h.ctx, target, "", 0)
	if err != nil {
		h.s.printLoginError(err, loginName(h.s, target, ""))
		return nil, "", &RPCError{Kind: "needs_login", Message: fmt.Sprintf("logging in to %s failed", target), Hint: "ssh said why, above"}
	}
	h.s.offerDeviceKey(h.ctx, l)
	h.s.host.Adopt(l.to.Address(), l.client)
	m, err := h.call("machine.connect", map[string]any{"machine": name})
	if err != nil {
		return nil, "", err
	}
	return m, fmt.Sprintf("logged in to %s: %s", name, lineState(m)), nil
}

func (h *hcRun) label(args []string) (any, string, error) {
	if len(args) < 2 {
		return nil, "", usage("hc label <terminal> key=value...")
	}
	labels := map[string]string{}
	for _, kv := range args[1:] {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || k == "" {
			return nil, "", usage(fmt.Sprintf("invalid K=V: %s", kv))
		}
		labels[k] = v
	}
	t, err := h.call("terminal.label", map[string]any{"terminal": args[0], "labels": labels})
	if err != nil {
		return nil, "", err
	}
	return t, describe(t), nil
}

// describe is hc's describe: a terminal and its facts.
func describe(t map[string]any) string {
	var labels []string
	if m, ok := t["labels"].(map[string]any); ok {
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sortStrings(keys)
		for _, k := range keys {
			labels = append(labels, k+"="+str(m[k]))
		}
	}
	dash := func(v any) string {
		if s := str(v); s != "" {
			return s
		}
		return "-"
	}
	var argv []string
	for _, a := range anyList(t["argv"]) {
		argv = append(argv, str(a))
	}
	cwd := str(t["cwd"])
	if f, ok := t["foreground"].(map[string]any); ok && str(f["cwd"]) != "" {
		cwd = str(f["cwd"])
	}
	lbl := "-"
	if len(labels) > 0 {
		lbl = strings.Join(labels, " ")
	}
	pid := "null"
	if p, ok := t["pid"].(float64); ok {
		pid = fmt.Sprint(int64(p))
	}
	return fmt.Sprintf("%s %s\n  name: %s\n  parent: %s\n  command: %s\n  cwd: %s\n  pid: %s\n  labels: %s",
		dash(t["address"]), summary(t), dash(t["name"]), dash(t["parent"]), strings.Join(argv, " "), dash(cwd), pid, lbl)
}

func summary(t map[string]any) string {
	if str(t["state"]) == "live" {
		if st, ok := t["status"].(map[string]any); ok && str(st["state"]) != "" {
			return fmt.Sprintf("live, %s (turn %v)", str(st["state"]), t["turn"])
		}
		return "live"
	}
	reason := str(t["reason"])
	if reason == "" {
		reason = "finished"
	}
	if c, ok := t["exit_code"].(float64); ok {
		return fmt.Sprintf("finished (%s, exit %d)", reason, int(c))
	}
	if sig, ok := t["signal"].(float64); ok {
		return fmt.Sprintf("finished (%s, signal %d)", reason, int(sig))
	}
	return fmt.Sprintf("finished (%s)", reason)
}

func anyList(v any) []any {
	a, _ := v.([]any)
	return a
}

func sortStrings(a []string) {
	for i := 1; i < len(a); i++ {
		for j := i; j > 0 && a[j] < a[j-1]; j-- {
			a[j], a[j-1] = a[j-1], a[j]
		}
	}
}

// ls is `hc ls`: one row per terminal (address, name, agent, where, status),
// then each machine that is not connected.
func (h *hcRun) ls(args []string) (any, string, error) {
	all := false
	for _, a := range args {
		if a == "--all" || a == "-a" {
			all = true
		} else {
			return nil, "", usage(fmt.Sprintf("unexpected argument '%s'", a))
		}
	}
	r, err := h.call("terminal.list", map[string]any{"all": all})
	if err != nil {
		return nil, "", err
	}
	type row struct{ cells [5]string }
	var rows []row
	widths := [5]int{len("ADDRESS"), len("NAME"), len("AGENT"), len("WHERE"), 0}
	for _, t := range list(r["terminals"]) {
		agent := ""
		if st, ok := t["status"].(map[string]any); ok && str(st["app"]) != "" {
			agent = str(st["app"])
		} else if a := anyList(t["argv"]); len(a) > 0 {
			agent = str(a[0])
			if i := strings.LastIndex(agent, "/"); i >= 0 {
				agent = agent[i+1:]
			}
		}
		where := ""
		if l, ok := t["labels"].(map[string]any); ok {
			where = str(l["where"])
		}
		if where == "" {
			where = folder(h.s, t)
		}
		status := summary(t)
		cells := [5]string{str(t["address"]), str(t["name"]), agent, where, status}
		for i := 0; i < 4; i++ {
			if len(cells[i]) > widths[i] {
				widths[i] = len(cells[i])
			}
		}
		rows = append(rows, row{cells})
	}
	var out []string
	if len(rows) > 0 {
		line := func(c [5]string) string {
			return strings.TrimRight(fmt.Sprintf("%-*s  %-*s  %-*s  %-*s  %s", widths[0], c[0], widths[1], c[1], widths[2], c[2], widths[3], c[3], c[4]), " ")
		}
		out = append(out, "\x1b[2m"+line([5]string{"ADDRESS", "NAME", "AGENT", "WHERE", "STATUS"})+"\x1b[22m")
		for _, r := range rows {
			out = append(out, line(r.cells))
		}
	} else {
		out = append(out, "no live terminals")
	}
	for _, m := range list(r["machines"]) {
		if str(m["state"]) != "connected" {
			out = append(out, fmt.Sprintf("%s: %s", str(m["name"]), lineState(m)))
		}
	}
	if n, ok := r["hidden_finished"].(float64); ok && n > 0 {
		out = append(out, fmt.Sprintf("%d finished hidden (--all)", int(n)))
	}
	return r, strings.Join(out, "\n"), nil
}

// folder is the last folder of a terminal's cwd, ~ for the home.
func folder(s *Shell, t map[string]any) string {
	cwd := str(t["cwd"])
	if f, ok := t["foreground"].(map[string]any); ok && str(f["cwd"]) != "" {
		cwd = str(f["cwd"])
	}
	c := strings.TrimRight(cwd, "/")
	if c == strings.TrimRight(s.host.Home(), "/") {
		return "~"
	}
	if i := strings.LastIndex(c, "/"); i >= 0 && i < len(c)-1 {
		return c[i+1:]
	}
	return cwd
}
