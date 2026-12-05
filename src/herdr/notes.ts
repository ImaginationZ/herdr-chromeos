// Release notes, as herdr-app src/update_notes.rs at a5b0c75000d0 keeps
// them, for this project's own versions (docs/herdr-parity.md, deviation
// 10): the notes are this repository's CHANGELOG.md, in herdr-app's format
// (`## [x.y.z] - YYYY-MM-DD`, `### New` with `- **Headline.** detail`,
// `### Fixed`, `<!-- spotlight -->`), bundled with the app. No notes are
// fetched and no media is downloaded: an item's media list stays empty.
// What ran last and which spotlights were shown is `update-notes.json` in
// appHome(), as in herdr-app.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

export interface Item {
  headline: string;
  detail: string;
  fixed: boolean;
  media: { path: string; width: number; height: number }[];
}

export interface Note {
  version: string;
  date: string;
  items: Item[];
  spotlight: boolean;
}

/** The platform herdr-app's `<!-- only … -->` and `<!-- spotlight … -->` markers name for this app. */
const OS = "linux";

/** `parse_for_os`. */
export function parse(text: string, os = OS): Note[] {
  const notes: Note[] = [];
  let fixed = false;
  let visible = true;
  const applies = (platforms: string) => platforms.trim() === "" || platforms.trim().split(/\s+/).includes(os);
  const lines = text.split("\n").map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const note = notes.at(-1);
    if (line.startsWith("## [")) {
      const at = line.indexOf("] - ");
      if (at >= 0) {
        notes.push({ version: line.slice(4, at), date: line.slice(at + 4), items: [], spotlight: false });
        fixed = false;
      }
    } else if (note) {
      const spot = /^<!-- spotlight (.*)-->$/.exec(line) ?? (line === "<!-- spotlight -->" ? [line, ""] : null);
      if (spot) note.spotlight ||= applies(spot[1]!);
      else if (line.startsWith("### ")) fixed = line === "### Fixed";
      else if (line.startsWith("- ")) {
        const only = /^<!-- only (.*)-->$/.exec(lines[i + 1] ?? "");
        visible = !only || applies(only[1]!);
        if (!visible) continue;
        const text = line.slice(2);
        const m = /^\*\*(.*?)\*\*(.*)$/.exec(text);
        note.items.push({ headline: m ? m[1]! : "", detail: m ? m[2]!.trim() : text, fixed, media: [] });
      }
    }
  }
  return notes.sort((a, b) => (newer(a.version, b.version) ? -1 : newer(b.version, a.version) ? 1 : 0));
}

/** `update::newer`: `a` is a later version than `b` (numeric parts, then a release over its pre-releases). */
export function newer(a: string, b: string): boolean {
  const split = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split("+")[0]!.split(/-(.*)/s);
    return { parts: core.split(".").map((x) => Number(x) || 0), pre: pre ?? null };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length, 3); i++) {
    const [p, q] = [x.parts[i] ?? 0, y.parts[i] ?? 0];
    if (p !== q) return p > q;
  }
  if (x.pre === y.pre) return false;
  if (x.pre === null) return true;
  if (y.pre === null) return false;
  return x.pre > y.pre;
}

export interface Record {
  last_run: string | null;
  presented: string[];
}

/** `Launch`: this run's version, the one that ran before, and whether it changed. */
export class Launch {
  readonly previous: string | null;
  readonly changed: boolean;
  constructor(
    readonly record: Record,
    readonly running: string,
    firstInstall: boolean,
  ) {
    this.previous = record.last_run;
    this.changed = !firstInstall && (this.previous === null || newer(running, this.previous));
    record.last_run = running;
  }

  /** `range`: the notes asked for. With no target: since the version that ran last, else this version's own. */
  range(notes: Note[], target: string | null): Note[] {
    let lower: string | null;
    let upper: string;
    if (target !== null) [lower, upper] = [this.running, target];
    else if (this.previous !== null && newer(this.previous, this.running)) return [];
    else [lower, upper] = [this.previous !== null && newer(this.running, this.previous) ? this.previous : null, this.running];
    return notes.filter((n) => !newer(n.version, upper) && (lower === null ? n.version === upper : newer(n.version, lower)));
  }

  /** `spotlights`: notes of this range marked spotlight and not shown yet. */
  spotlights(notes: Note[]): Note[] {
    if (!this.changed) return [];
    return this.range(notes, null).filter((n) => n.spotlight && !this.record.presented.includes(n.version));
  }

  /** `presented`: spotlight versions shown in full. */
  present(versions: string[], notes: Note[]): void {
    for (const v of versions) {
      if (notes.some((n) => n.version === v && n.spotlight) && !this.record.presented.includes(v)) this.record.presented.push(v);
    }
  }
}

export function readRecord(text: string | null): Record {
  try {
    const v = text ? JSON.parse(text) : {};
    return { last_run: typeof v?.last_run === "string" ? v.last_run : null, presented: Array.isArray(v?.presented) ? v.presented.filter((p: unknown) => typeof p === "string") : [] };
  } catch {
    return { last_run: null, presented: [] };
  }
}
