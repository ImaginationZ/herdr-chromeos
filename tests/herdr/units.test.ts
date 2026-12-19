// Ported from herdr-app (a5b0c75000d0) src/commands.rs, src/mirror_sync.rs,
// src/hc.rs (EventLines), src/programs.rs and src/keys.rs tests.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS, find, missing, shorthand, validateArgs } from "../../src/herdr/commands.ts";
import { CoreError } from "../../src/herdr/core.ts";
import { EventLines, agentSince } from "../../src/herdr/events.ts";
import * as K from "../../src/herdr/keys.ts";
import { Slot, round } from "../../src/herdr/mirror-sync.ts";
import * as P from "../../src/herdr/programs.ts";
import * as S from "../../src/herdr/settings.ts";

const upstream = join(import.meta.dir, "../../upstream/herdr-app");
// Commands backported from herdr-app past the pin (docs/herdr-parity.md, *System notifications*): not in the pin's guide or table.
const BACKPORTED = ["app.test_notification"];

describe("commands.rs", () => {
  test("the guide names every command", () => {
    const guide = readFileSync(join(upstream, "defaults/AGENTS.md"), "utf8");
    expect(COMMANDS.map((c) => c.name).filter((n) => !guide.includes(`\`${n}`) && !BACKPORTED.includes(n))).toEqual([]);
  });

  test("unknown arguments are rejected for every command", () => {
    for (const c of COMMANDS) {
      const error = validateArgs(c, { typo: "target" })!;
      expect(error).toContain(c.name);
      expect(error).toContain("unknown argument(s): typo");
      expect(error).toContain("valid arguments:");
      expect(validateArgs(c, null)).toBeNull();
      expect(validateArgs(c, {})).toBeNull();
      expect(validateArgs(c, ["target"])).not.toBeNull();
      expect(validateArgs(c, Object.fromEntries(c.args.map((a) => [a.name, "target"])))).toBeNull();
    }
    const close = find("space.close")!;
    expect(validateArgs(close, { space: "X", confirmed: true })).toBe("space.close: unknown argument(s): space; valid arguments: id, confirmed");
    expect(validateArgs(close, { id: "X", confirmed: true })).toBeNull();
  });

  test("malformed targets cannot fall back to the current work", () => {
    for (const [name, arg] of [["tab.close", "id"], ["pane.close", "pane"], ["space.close", "id"], ["tab.new", "space"], ["terminal.show", "terminal"], ["pane.swap", "pane"], ["pane.swap", "target"]]) {
      const c = find(name!)!;
      for (const value of [123, false, [], { id: "target" }]) {
        const error = validateArgs(c, { [arg!]: value })!;
        expect(error.includes(name!) && error.includes(arg!)).toBe(true);
      }
      for (const value of [null, "target"]) expect(validateArgs(c, { [arg!]: value })).toBeNull();
    }
  });

  test("names are unique and shorthand fills the first argument", () => {
    expect(new Set(COMMANDS.map((c) => c.name)).size).toBe(COMMANDS.length);
    expect(shorthand(find("tab.select")!, "3")).toEqual({ index: 3 });
    expect(shorthand(find("agent.select")!, "3")).toEqual({ index: 3 });
    expect(shorthand(find("pane.split")!, "right")).toEqual({ direction: "right" });
    const move = find("space.move")!;
    expect(missing(move, { id: " ", index: 1 })).toBe("id");
    expect(missing(move, { id: "sp1", index: 1 })).toBeNull();
    expect(missing(find("space.new")!, {})).toBeNull();
  });

  test("the table is the Rust's, command for command", () => {
    const rust = readFileSync(join(upstream, "src/commands.rs"), "utf8");
    const names = [...rust.matchAll(/cmd\("([^"]+)"/g)].map((m) => m[1]);
    expect(COMMANDS.map((c) => c.name).filter((n) => !BACKPORTED.includes(n))).toEqual(names as string[]);
  });
});

describe("mirror_sync.rs", () => {
  test("layout loading ends on read failure and restarts on reconnect", () => {
    const slot = new Slot();
    expect(slot.layout()).toBe("unavailable");
    slot.connection(true, 1, null);
    expect(slot.layout()).toBe("loading");
    slot.readAttempted = true;
    expect(slot.layout()).toBe("unavailable");
    slot.connection(true, 1, null);
    expect(slot.layout()).toBe("unavailable");
    slot.available = true;
    expect(slot.layout()).toBe("ready");
    slot.connection(false, 2, "offline");
    expect(slot.layout()).toBe("unavailable");
    slot.connection(true, 3, null);
    expect(slot.layout()).toBe("loading");
  });

  test("blocked reads wait for an event or reconnect", () => {
    const slot = Object.assign(new Slot(), { blocked: true, connected: true });
    expect(slot.ready()).toBe(false);
    slot.dirty = true;
    expect(slot.ready()).toBe(true);
    slot.pending = Promise.resolve();
    expect(slot.ready()).toBe(false);
    slot.pending = null;
    slot.dirty = false;
    expect(slot.ready()).toBe(false);
    slot.blocked = false;
    expect(slot.ready()).toBe(true);
  });

  test("offline slots do not read even when dirty", () => {
    const slot = new Slot();
    slot.connection(false, 1, "machine is connecting");
    slot.dirty = true;
    expect(slot.ready()).toBe(false);
    expect(slot.error).toBe("machine is connecting");
    slot.connection(true, 2, null);
    expect(slot.ready()).toBe(true);
    expect(slot.error).toBeNull();
  });

  test("reconnect rearms blocked slots but a connected poll does not", () => {
    const slot = new Slot();
    slot.connection(true, 1, null);
    slot.blocked = true;
    slot.dirty = false;
    slot.connection(true, 1, null);
    expect(slot.ready()).toBe(false);
    slot.connection(true, 2, null);
    expect(slot.ready()).toBe(true);
    expect(slot.blocked).toBe(false);
    slot.blocked = true;
    slot.dirty = false;
    slot.connection(false, 3, "needs_update");
    expect(slot.ready()).toBe(false);
    slot.connection(true, 4, null);
    expect(slot.ready()).toBe(true);
  });

  test("login and update errors keep the real reason and hint", async () => {
    for (const kind of ["needs_login", "needs_update"]) {
      const core = { hello: { core: { id: "", name: "" } }, call: async () => { throw new CoreError("doc.get: cannot use machine (run hc machine login)", kind); } } as any;
      const [, outcome] = await round(core, { machine: "m", version: 0, write: null });
      expect(outcome.kind).toBe("blocked");
      expect((outcome as any).error).toContain("cannot use machine");
      expect((outcome as any).error).toContain("run hc machine login");
    }
  });

  test("a conflict re-reads; undecodable documents and versions say so", async () => {
    const calls: string[] = [];
    const core = {
      call: async (method: string) => {
        calls.push(method);
        if (method === "doc.set") throw new CoreError("doc.set: version mismatch", "conflict");
        return { value: { spaces: [{ id: "s", tabs: [] }] }, version: 7 };
      },
    } as any;
    const [, outcome] = await round(core, { machine: "m", version: 3, write: { spaces: [] } });
    expect(calls).toEqual(["doc.set", "doc.get"]);
    expect(outcome).toMatchObject({ kind: "conflict", version: 7 });
    const bad = { call: async () => ({ value: { spaces: 3 }, version: 1 }) } as any;
    expect((await round(bad, { machine: "m", version: 0, write: null }))[1]).toMatchObject({ kind: "undecodable" });
    const noVersion = { call: async () => ({ value: null }) } as any;
    expect((await round(noVersion, { machine: "m", version: 0, write: null }))[1]).toEqual({ kind: "undecodable", error: "Layout document has no version" });
  });
});

describe("hc.rs EventLines", () => {
  const event = (seq: number, type: string, terminal: string, data: unknown) => ({ seq, type, terminal, data });
  const rec = (a: string) => ({ address: a, state: "live", title: "", labels: {}, status: null });
  const addresses = (l: EventLines) => l.live().terminals.map((t) => t.address);

  test("the event stream keeps the terminals as the core has them", () => {
    const lines = new EventLines({ seq: 5, terminals: [rec("t1")] });
    expect(addresses(lines)).toEqual(["t1"]);
    expect(lines.event(event(5, "title", "t1", { title: "old" })).terminals).toBe(false);
    expect(lines.event(event(6, "created", "t2", rec("t2"))).terminals).toBe(true);
    expect(lines.event(event(7, "title", "t1", { title: "hi" }))).toEqual({ docs: false, terminals: true });
    expect(addresses(lines)).toEqual(["t1", "t2"]);
    expect(lines.live().terminals[0].title).toBe("hi");
    lines.event(event(8, "status", "t2", { status: { state: "working" }, records: {}, reported: true }));
    lines.event(event(9, "foreground", "t2", { pid: 7, name: "vim", argv: ["vim"], cwd: "/src" }));
    expect(lines.live().terminals[1].status.state).toBe("working");
    expect(lines.live().terminals[1].foreground.cwd).toBe("/src");
    lines.event(event(10, "finished", "t1", { reason: "exited", exit_code: 0, signal: null, finished_ms: 1 }));
    expect(addresses(lines)).toEqual(["t2"]);
    lines.event(event(11, "removed", "t2", {}));
    expect(addresses(lines)).toEqual([]);
    expect(lines.missed({ seq: 20, terminals: [rec("t9")] })).toEqual({ docs: true, terminals: true });
    expect(addresses(lines)).toEqual(["t9"]);
    expect(lines.event({ seq: 21, type: "doc", data: { name: "herdr-app", version: 2 } }).docs).toBe(true);
  });

  test("agent times follow state words and support older cores", () => {
    const lines = new EventLines({ seq: 0, terminals: [
      { address: "t1", state: "live", status: { state: "working" }, status_ms: 123 },
      { address: "remote/t1", state: "live", status: { state: "working" } },
    ] });
    expect(agentSince(lines.terminals[0])).toBe(123);
    expect(agentSince(lines.terminals[1])).toBeNull();
    expect(lines.apply({ terminal: "t1", type: "status", data: { status: { state: "working", app: "pi" } } })).toBe(true);
    expect(agentSince(lines.terminals[0])).toBe(123);
    lines.apply({ terminal: "t1", type: "status", data: { status: { state: "idle" }, status_ms: 456 } });
    expect(agentSince(lines.terminals[0])).toBe(456);
    lines.apply({ terminal: "remote/t1", type: "status", data: { status: { state: "blocked" } } });
    const observed = agentSince(lines.terminals[1])!;
    expect(observed).toBeGreaterThan(0);
    lines.apply({ terminal: "remote/t1", type: "labels", data: { record: { address: "remote/t1", state: "live", status: { state: "blocked" }, labels: { "herdr.seen": "1" } } } });
    expect(agentSince(lines.terminals[1])).toBe(observed);
    lines.apply({ terminal: "t1", type: "labels", data: { record: { address: "t1", state: "live", status: { state: "idle" }, status_ms: 455, labels: { "herdr.seen": "1" } } } });
    expect(agentSince(lines.terminals[0])).toBe(456);
  });

  test("a seen write stays known under a later, lower one", () => {
    const labels = (seq: number, seen: string) => ({ seq, type: "labels", terminal: "t1", data: { labels: { "herdr.seen": seen } } });
    const lines = new EventLines({ seq: 1, terminals: [{ address: "t1", state: "live", labels: {} }] });
    expect(lines.takeSeen()).toEqual([new Map(), true]);
    lines.event(labels(2, "5"));
    lines.event(labels(3, "4"));
    expect(lines.live().terminals[0].labels["herdr.seen"]).toBe("4");
    expect(lines.takeSeen()).toEqual([new Map([["t1", 5]]), false]);
    expect(lines.takeSeen()).toEqual([new Map(), false]);
    lines.missed({ seq: 9, terminals: [] });
    expect(lines.takeSeen()[1]).toBe(true);
  });

  test("parent addresses match the viewing core's terminal addresses", () => {
    const lines = new EventLines({ seq: 0, terminals: [
      { address: "beta/t2", state: "live", parent: "host-local/t1" },
      { address: "beta/t3", state: "live", parent: "host-alpha/t4" },
      { address: "beta/t6", state: "live", parent: "t7" },
      { address: "t10", state: "live", parent: "alpha-id/t4" },
      { address: "t11", state: "live", parent: "local-id/t1" },
      { address: "t12", state: "live", parent: "alpha/t4" },
      { address: "t13", state: "live", parent: "unknown/t1" },
      { address: "t14", state: "live", parent: null },
      { address: "t15", state: "live", parent: "shared-host/t4" },
      { address: "t16", state: "live", parent: "beta/t4" },
    ] });
    const hello = { core: { id: "local-id", name: "host-local" } };
    const machines = { machines: [
      { name: "alpha", id: "alpha-id", host: "host-alpha" },
      { name: "beta", id: "beta-id", host: "host-beta" },
      { name: "gamma", id: "gamma-id", host: "shared-host" },
      { name: "delta", id: "delta-id", host: "shared-host" },
      { name: "epsilon", id: "epsilon-id", host: "beta" },
    ] };
    expect(lines.liveFor(hello, machines).terminals.map((t) => t.parent)).toEqual(["t1", "alpha/t4", "t7", "alpha/t4", "t1", "alpha/t4", "unknown/t1", null, "shared-host/t4", "beta/t4"]);
  });
});

describe("programs.rs", () => {
  const key = (app: string | null, argv: string[]) => P.of(app, argv).key;

  test("agents, shells, tools and what interpreters run", () => {
    expect(key("claude-code", ["/bin/zsh"])).toBe("claude");
    expect(key("grok-build", ["/bin/zsh"])).toBe("grok");
    expect(key("dsh-tui", ["/bin/zsh"])).toBe("dsh-tui");
    expect(key(null, ["dsh-tui"])).toBe("dsh-tui");
    expect(key("goose", ["/bin/zsh"])).toBe("goose");
    expect(key(null, ["goose"])).toBe("goose");
    expect(key(null, ["agent"])).toBe("cursor");
    expect(key("agent", [])).toBe("cursor");
    expect(key("cursor-agent", [])).toBe("cursor");
    expect(key("newagent", [])).toBe("agent");
    expect(P.startable().some((a) => a.key === "cursor" && JSON.stringify(a.run) === '["agent"]')).toBe(true);
    P.load(JSON.stringify({ programs: { python3: { name: "Project Python" } } }));
    expect(P.of(null, ["python3"])).toMatchObject({ key: "python3", name: "Project Python" });
    P.load(null);
    expect(key(null, ["/bin/zsh"])).toBe("shell");
    expect(key(null, ["-zsh"])).toBe("shell");
    expect(key(null, ["nvim", "x.rs"])).toBe("nvim");
    expect(key(null, ["vi"])).toBe("vim");
    expect(key(null, ["node", "/x/node_modules/.bin/vite", "dev"])).toBe("vite");
    expect(key(null, ["npx", "vitest"])).toBe("vitest");
    expect(key(null, ["node", "server.js"])).toBe("node");
    expect(key(null, ["python3", "-m", "http.server", "8799"])).toBe("python");
    expect(key(null, ["uv", "run", "pytest"])).toBe("pytest");
    expect(key(null, ["mytool"])).toBe("program");
    expect(key(null, ["/bin/zsh", "-ic", '"$@"; exec "$0" -i', "/bin/zsh", "vi", "x"])).toBe("vim");
    expect(key(null, ["/usr/bin/fish", "-ic", "command $argv[2..]; exec $argv[1] -i", "/usr/bin/fish", "vi", "x"])).toBe("vim");
    expect(key(null, ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "cursor-agent"])).toBe("cursor");
    expect(key(null, ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"])).toBe("shell");
  });

  test("a remote agent starts in that machine's login shell, its command after argv[3]", () => {
    const argv = P.launch(["claude", "fix it"]);
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(argv.slice(3)).toEqual(["sh", "claude", "fix it"]);
    expect(argv[2]).toContain(`exec "$shell" -lic '"$@"; exec "$0" -li' "$shell" "$@"`);
    // programs.rs reads past the wrapper: the pane shows the agent.
    expect(key(null, argv)).toBe("claude");
  });
});

describe("keys.rs and settings.rs", () => {
  test("0.1.0's names become today's; a gone mod's binding is left out", () => {
    expect(K.current("project.new")).toBe("space.new");
    expect(K.current("context.close")).toBe("tab.close");
    expect(K.current("mod.open:start")).toBe("tab.new");
    expect(K.current("project.custom")).toBe("project.custom");
    const list = K.listing(JSON.stringify({ global: { "ctrl-1": "context.select:1", "ctrl-2": "ribbon.next", "ctrl-3": { command: "tab.new" } } }), () => false);
    expect(list).toEqual([
      { section: "global", keys: "ctrl-1", action: "tab.select:1" },
      { section: "global", keys: "ctrl-3", action: '{"command":"tab.new"}' },
      { section: "global", keys: "ctrl-alt-shift-escape", action: "app.reset" },
    ]);
    expect(K.listing(null, () => true).length).toBeGreaterThan(10);
  });

  test("settings compose the layout's look over the person's over Herdr's", () => {
    const person = S.parsePerson(JSON.stringify({ theme: { light: "paper", dark: "ink" }, font_size: 15, terminal_line_height: 3 }));
    const s = S.compose(person, { font_size: 12 }, true);
    expect(s).toMatchObject({ theme: "ink", theme_light: "paper", theme_dark: "ink", font_size: 12, terminal_line_height: 2, ui_font_family: "Geist", font_family: "JetBrains Mono", terminal_padding: [10, 6] });
    expect(S.compose(S.parsePerson(JSON.stringify({ appearance: "light" })), {}, true).theme).toBe("paper");
    const t = S.themeOf(s, () => null);
    expect(t.background).toBe("#111720");
    expect(t.ansi4).toBe("#91b6ee");
    expect(Object.keys(t)).toContain("solid_foreground");
    const atom = readFileSync(join(upstream, "defaults/themes/atom-one-dark.json"), "utf8");
    expect(S.themeOf(S.compose(S.defaultPerson(), { theme: "atom-one-dark" }, true), (p) => (p === "themes/atom-one-dark.json" ? atom : null)).background).toBe(JSON.parse(atom).background.toLowerCase());
  });
});
