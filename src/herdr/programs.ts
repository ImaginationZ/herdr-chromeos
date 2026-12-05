// Port of herdr-app src/programs.rs at a5b0c75000d0: what runs in a
// terminal, as people see it (a name, an icon and a tile), from
// defaults/programs.json with the person's programs.json in the app's home
// on top, entry by entry. The PowerShell forms (`pwsh -NoExit -Command`)
// are not read: no machine this app reaches starts agents that way yet.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import BUILT_IN from "../../upstream/herdr-app/defaults/programs.json" with { type: "json" };

interface Entry {
  name?: string;
  icon?: string;
  tint?: boolean;
  tile?: string;
  color?: string;
  match?: string[];
  run?: string[];
}

interface Table {
  shells: string[];
  interpreters: string[];
  programs: Record<string, Entry>;
}

export const AGENTS_FIRST = ["claude", "codex", "pi", "opencode", "cursor", "copilot", "amp", "gemini", "grok"];

const sortedKeys = (o: Record<string, unknown>) => Object.keys(o).sort();

function over(base: Entry, mine: Entry): Entry {
  const e = { ...base };
  for (const k of ["name", "icon", "tint", "tile", "color"] as const) if (mine[k] !== undefined && mine[k] !== null) (e as Record<string, unknown>)[k] = mine[k];
  if (mine.match?.length) e.match = mine.match;
  if (mine.run?.length) e.run = mine.run;
  return e;
}

let table: Table = structuredClone(BUILT_IN) as Table;

/** `programs::load`: the built-in table with the person's on top; unreadable: the built-in one. */
export function load(person: string | null): string | null {
  const t = structuredClone(BUILT_IN) as Table;
  if (person !== null) {
    try {
      const mine = JSON.parse(person) as Partial<Table>;
      if (mine.shells) t.shells = mine.shells;
      if (mine.interpreters) t.interpreters = mine.interpreters;
      for (const [k, e] of Object.entries(mine.programs ?? {})) t.programs[k] = over(t.programs[k] ?? {}, e);
    } catch (e) {
      table = t;
      return `programs.json: ${(e as Error).message}`;
    }
  }
  table = t;
  return null;
}

function base(s: string): string {
  let out = s.split(/[/\\]/).pop() ?? s;
  out = out.replace(/^-+/, "");
  return out.length >= 4 && out.slice(-4).toLowerCase() === ".exe" ? out.slice(0, -4) : out;
}

function find(t: Table, name: string): [string, Entry] | null {
  const lower = name.toLowerCase();
  const keys = sortedKeys(t.programs);
  const byKey = keys.find((k) => k === name || k.toLowerCase() === lower);
  const byMatch = keys.find((k) => (t.programs[k]!.match ?? []).some((a) => a === name || a.toLowerCase() === lower));
  if (byKey !== undefined && byMatch !== undefined && byKey === "agent") return [byMatch, t.programs[byMatch]!];
  if (byKey !== undefined) return [byKey, t.programs[byKey]!];
  if (byMatch !== undefined) return [byMatch, t.programs[byMatch]!];
  return null;
}

function shown(key: string, e: Entry, name: string | null, shell: boolean, agent: boolean) {
  return { key, name: name ?? e.name ?? key, icon: e.icon ?? null, tint: e.tint ?? true, tile: e.tile ?? null, color: e.color ?? null, shell, agent };
}

/** A color for a program nobody listed, the same every time (FNV-1a over its bytes). */
export function hashColor(s: string): string {
  const PALETTE = ["#6d5bd0", "#2f80ed", "#0f9d8a", "#d9822b", "#c2417d", "#3a7d44", "#8a5a44", "#4e5d94"];
  let h = 2166136261;
  for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 16777619) >>> 0;
  return PALETTE[h % PALETTE.length]!;
}

function resolve(t: Table, app: string | null, argv: string[]): ReturnType<typeof shown> {
  if (app) {
    const f = find(t, app);
    return f ? shown(f[0], f[1], null, false, true) : shown("agent", t.programs.agent ?? {}, app, false, true);
  }
  if (
    argv.length > 4 &&
    t.shells.includes(base(argv[0]!)) &&
    argv[1]!.startsWith("-") &&
    argv[1]!.endsWith("c") &&
    (argv[2]!.includes('"$@"') || ["command $argv[2..]; exec $argv[1] -i", "command $argv[2..]; exec $argv[1] -li"].includes(argv[2]!))
  ) {
    return resolve(t, null, argv.slice(4));
  }
  if (argv.length === 0) return shown("shell", t.programs.shell ?? {}, null, true, false);
  const first = base(argv[0]!);
  if (t.interpreters.includes(first)) {
    for (const arg of argv.slice(1).filter((a) => !a.startsWith("-"))) {
      const name = base(arg);
      const ext = [".js", ".mjs", ".cjs", ".ts", ".py", ".rb"].find((x) => name.endsWith(x));
      const stem = ext ? name.slice(0, -ext.length) : name;
      const f = find(t, stem);
      if (f && !t.interpreters.includes(f[0])) return shown(f[0], f[1], null, false, false);
    }
  }
  const f = find(t, first);
  if (f) return shown(f[0], f[1], null, false, false);
  if (t.shells.includes(first)) return shown("shell", t.programs.shell ?? {}, first, true, false);
  const e = { ...(t.programs.program ?? {}), tile: hashColor(first), color: "#ffffff" };
  return shown("program", e, first, false, false);
}

/** How a terminal shows: from the agent's own report (`app`), else the program it runs (`argv`). */
export function of(app: string | null, argv: string[]) {
  return resolve(table, app, argv);
}

/** How the app calls an agent ("Kiro finished"), from its 7501 `app`. */
export function name(app: string): string {
  const f = find(table, app);
  return f ? (f[1].name ?? f[0]) : app;
}

/** Every agent the table can start (entries with `run`), most picked first. */
export function startable() {
  const rank = (k: string) => (AGENTS_FIRST.includes(k) ? AGENTS_FIRST.indexOf(k) : AGENTS_FIRST.length);
  return sortedKeys(table.programs)
    .filter((k) => (table.programs[k]!.run ?? []).length > 0)
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => ({ ...shown(k, table.programs[k]!, null, false, true), run: table.programs[k]!.run! }));
}

/** `remote_shell::launch`: an agent in that machine's login shell, which stays when it exits. */
export function launch(command: string[]): string[] {
  return inShell('"$@"; exec "$0" -li', "command $argv[2..]; exec $argv[1] -li", '"$@"; exec "${SHELL:-sh}" -i', command);
}

/** `remote_shell::check`: which commands that machine's login shell finds. */
export function check(commands: string[]): string[] {
  const posix = `for c; do unalias -- "$c" 2>/dev/null; command -v "$c" >/dev/null 2>&1 && printf 'herdr-has:%s\\n' "$c"; done; printf '\\nherdr-check-complete\\n'`;
  return inShell(posix, "for c in $argv[2..]; command -v $c >/dev/null 2>&1; and printf 'herdr-has:%s\\n' $c; end; printf '\\nherdr-check-complete\\n'", posix, commands);
}

function inShell(posix: string, fish: string, fallback: string, args: string[]): string[] {
  const quote = (s: string) => s.replaceAll("'", "'\\''");
  const script = `shell=\${SHELL:-/bin/sh}
case "\${shell##*/}" in
  fish) exec "$shell" -lic '${quote(fish)}' "$shell" "$@" ;;
  sh|bash|zsh|dash|ksh) exec "$shell" -lic '${quote(posix)}' "$shell" "$@" ;;
  *) exec sh -c '${quote(fallback)}' sh "$@" ;;
esac`;
  return ["sh", "-c", script, "sh", ...args];
}
