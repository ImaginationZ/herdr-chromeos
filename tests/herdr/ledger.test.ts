// The parity inventory against the code and the status table, so that
// nothing the inventory plans is left as a silent stub (playSound and
// setBadge were, until 0.9.1):
//
// - Every function of herdr.d.ts that docs/parity/api.md plans in TypeScript
//   ("TS app state", "TS over hc") is exported by src/herdr/herdr.ts and uses
//   its arguments.
// - Every function there that ignores its arguments is one the inventory cuts,
//   and docs/herdr-parity.md names it.
// - Every row of Settings in docs/parity/settings.md has a row in
//   docs/herdr-parity.md's *Settings, row by row*, which says it works as in
//   herdr-app, names an agreed deviation, or says what is missing.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const HERDR = read("src/herdr/herdr.ts");
const API = read("docs/parity/api.md");
const SETTINGS = read("docs/parity/settings.md");
const PARITY = read("docs/herdr-parity.md");

/** The text between a heading that starts with `from` and the next heading of that level. */
function section(doc: string, from: string): string {
  const start = doc.indexOf(`\n${from}`);
  if (start < 0) throw new Error(`no heading ${from}`);
  const level = from.match(/^#+/)![0];
  const rest = doc.slice(start + from.length + 1);
  const end = rest.search(new RegExp(`\\n${level} `));
  return end < 0 ? rest : rest.slice(0, end);
}

/** A Markdown table's body rows as trimmed cells (`\|` kept inside a cell). */
function rows(text: string): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("|") && !/^\|[\s|:-]+\|?$/.test(l))
    .map((l) => l.replace(/\\\|/g, "\u0000").split("|").slice(1, -1).map((c) => c.replace(/\u0000/g, "|").trim()))
    .slice(1);
}

/** From `start`, the text up to the bracket that closes the one at `start`. */
function balanced(s: string, start: number): string {
  const open = s[start]!;
  const close = ({ "(": ")", "{": "}", "[": "]" } as Record<string, string>)[open]!;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close && --depth === 0) return s.slice(start + 1, i);
  }
  throw new Error(`unbalanced ${open} at ${start}`);
}

/** Splits on commas outside brackets. */
function topLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if ("([{<".includes(ch)) depth++;
    else if (")]}>".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

interface Fn {
  params: string[];
  body: string;
}

/** An exported function of herdr.ts: its parameter names and its body. */
function exported(name: string): Fn | null {
  const m = new RegExp(`\\nexport (?:const ${name} = (?:async )?|(?:async )?function ${name})\\(`).exec(HERDR);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const list = balanced(HERDR, open);
  const params = topLevel(list)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (p.startsWith("{") || p.startsWith("[") ? "<destructured>" : p.match(/^(?:\.\.\.)?(\w+)/)![1]!));
  let at = open + list.length + 2;
  // Past a return type, to `=>` or `{`.
  if (HERDR[at - 1] !== ")") throw new Error(`cannot read ${name}'s parameters`);
  const arrow = HERDR.indexOf("=>", at);
  const brace = HERDR.indexOf("{", at);
  const isArrow = m[0].includes("const");
  if (isArrow) {
    at = arrow + 2;
    while (/\s/.test(HERDR[at]!)) at++;
  } else at = brace;
  if (HERDR[at] === "{") return { params, body: balanced(HERDR, at) };
  // An expression body, which may run over several lines: to the `;` outside brackets.
  let depth = 0;
  let end = at;
  for (; end < HERDR.length; end++) {
    const ch = HERDR[end]!;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === ";" && depth === 0) break;
  }
  return { params, body: HERDR.slice(at, end) };
}

/** A function that takes arguments and uses none of them does nothing with them: a stub. */
const isStub = (f: Fn) => f.params.length > 0 && !f.params.some((p) => p === "<destructured>" || new RegExp(`\\b${p}\\b`).test(f.body));

const planned = (verdict: string) => /TS (app state|over hc)/.test(verdict);

/** herdr.d.ts's functions in api.md's first table: name and verdict. */
const apiFunctions: [string, string][] = rows(section(API, "## 1. Functions and types"))
  .flatMap(([api, , , , verdict]) =>
    [...(api ?? "").matchAll(/`([a-z]\w*)(?:\(|`)/g)].map((m) => [m[1]!, verdict ?? ""] as [string, string]),
  );

describe("the API inventory against src/herdr/herdr.ts", () => {
  test("the inventory has functions to check", () => {
    expect(apiFunctions.length).toBeGreaterThan(40);
  });

  for (const [name, verdict] of apiFunctions) {
    if (!planned(verdict)) continue;
    test(`${name}: planned in TypeScript, so exported and not a stub`, () => {
      const f = exported(name);
      // Types (TabInfo, OverlaySpec, ...) have no function to export.
      if (f === null && !new RegExp(`\`${name}\\(`).test(API)) return;
      expect(f, `${name} is not exported by src/herdr/herdr.ts`).not.toBeNull();
      expect(isStub(f!), `${name} ignores its arguments (${f!.params.join(", ")}), but docs/parity/api.md plans it: "${verdict}"`).toBe(false);
    });
  }

  test("every stub is cut in the inventory and named in docs/herdr-parity.md", () => {
    const wrong: string[] = [];
    for (const [name, verdict] of apiFunctions) {
      const f = exported(name);
      if (!f || !isStub(f)) continue;
      if (planned(verdict)) wrong.push(`${name}: a stub, but planned ("${verdict}")`);
      else if (!PARITY.includes(`\`${name}\``)) wrong.push(`${name}: a stub that docs/herdr-parity.md does not name`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("Settings' rows against docs/herdr-parity.md", () => {
  // A row by its section and its row's name: the text before a parenthesis or a sentence's end.
  const key = (section: string, row: string) => `${section} | ${row.split(/ \(|\. /)[0]!.trim()}`;
  const inventory = rows(section(SETTINGS, "### Sections and rows")).map(([s, r]) => key(s!, r!));
  const ledger = rows(section(PARITY, "## Settings, row by row"));
  const deviations = new Set(rows(section(PARITY, "## Deviations")).map(([n]) => n));

  test("the inventory has rows", () => {
    expect(inventory.length).toBeGreaterThan(20);
  });

  test("each row of the inventory has one row in the table, and no more", () => {
    expect(ledger.map(([s, r]) => key(s!, r!)).sort()).toEqual([...inventory].sort());
  });

  test("each row says how it stands", () => {
    const wrong: string[] = [];
    for (const [s, r, status] of ledger) {
      const dev = status!.match(/^Deviation (\d+)/);
      if (dev ? !deviations.has(dev[1]!) : !/^(As herdr-app|Missing: \S)/.test(status!)) wrong.push(`${key(s!, r!)}: "${status}"`);
    }
    expect(wrong).toEqual([]);
  });
});
