// Syntax highlighting for the DOM Editor (src/kit/editor.js): herdr-shell's
// syntect highlighter (herdr-app crates/herdr-shell/src/syntax.rs) itself,
// built to WebAssembly from rust/syntax with herdr-app's syntect version and
// features. It parses with syntect's default Sublime grammars and names each
// run as `semantic_name` does: comment, string, string.escape, number,
// boolean, operator, keyword, function, type, variable, constant,
// punctuation, and for Markdown heading, strong, emphasis, code, quote, list
// and link. A language syntect has no syntax for is drawn plain, as there.
//
// In a page the module loads by itself from /herdr-syntax.wasm (the bundles
// put it at their root); until it is in, text is plain and `whenReady` tells
// the editors to draw again. Elsewhere (bun's tests) `loadSyntax(bytes)`.

/** rust/syntax's NAMES, by index. */
const NAMES = ["comment", "string.escape", "string", "number", "boolean", "operator", "keyword", "function", "type",
  "variable", "constant", "punctuation", "heading", "strong", "emphasis", "code", "quote", "list", "link"];
export const SYNTAX_WASM = "/herdr-syntax.wasm";

let wasm = null;
let loading = null;
const waiting = new Set();
const encoder = new TextEncoder();

/** Loads the module from bytes or a URL; once is enough, later calls return the first load. */
export function loadSyntax(source = SYNTAX_WASM) {
  loading ??= (async () => {
    const bytes = typeof source === "string" ? await (await fetch(source)).arrayBuffer() : source;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    wasm = instance.exports;
    for (const f of waiting) f();
    waiting.clear();
  })();
  return loading;
}

/** Calls `f` once the module is in, and returns false; true when it already is (and `f` is not called). */
export function whenReady(f) {
  if (wasm) return true;
  waiting.add(f);
  if (typeof document !== "undefined") loadSyntax().catch((e) => console.error("herdr-chromeos: syntax highlighting is off:", e));
  return false;
}

/** Runs `f(ptr, len)` over `s` as UTF-8 in the module's memory. */
function withString(s, f) {
  const bytes = encoder.encode(s);
  const ptr = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  try {
    return f(ptr, bytes.length);
  } finally {
    wasm.dealloc(ptr, bytes.length);
  }
}

/**
 * The name to highlight with for a language token or extension (syntect's
 * find_syntax_by_token, then by_extension): the name itself, or null when
 * syntect has none. Before the module is in, any name passes.
 */
export function language(name) {
  const token = String(name ?? "");
  if (!token) return null;
  if (!wasm) return token;
  return withString(token, (p, n) => wasm.has_syntax(p, n)) ? token : null;
}

/**
 * Runs of every line of `text`: one array per line of [start, end, name],
 * offsets within the line, in order. Plain (empty arrays) for a null
 * language or before the module is in.
 */
export function highlight(text, lang) {
  const lines = text.split("\n").map(() => []);
  if (!wasm || !lang) return lines;
  withString(lang, (lp, ln) => withString(text, (tp, tn) => {
    const count = wasm.highlight_utf8(lp, ln, tp, tn);
    const runs = new Uint32Array(wasm.memory.buffer, wasm.out(), count);
    for (let i = 0; i < count; i += 4) lines[runs[i]]?.push([runs[i + 1], runs[i + 2], NAMES[runs[i + 3]]]);
  }));
  return lines;
}

// syntax.rs SyntaxStyles: a mod's color for the name, else for its root,
// else (Markdown) for the code name it falls back to, else the dark defaults.
const FALLBACK = { heading: "keyword", strong: "keyword", list: "keyword", code: "string", quote: "comment", link: "function" };
const DEFAULTS = { comment: "#7f848e", string: "#98c379", number: "#d19a66", keyword: "#c678dd", boolean: "#e5c07b",
  constant: "#e5c07b", function: "#61afef", type: "#e5c07b", operator: "#56b6c2" };

/** The CSS a semantic name draws with, given the mod's `syntax` colors; null for plain text. */
export function styleOf(name, syntax = {}) {
  const root = name.split(".")[0];
  const fb = FALLBACK[root];
  const color = syntax[name] ?? syntax[root] ?? (fb && syntax[fb]) ?? DEFAULTS[fb ?? root] ?? null;
  const bold = root === "heading" || root === "strong";
  const italic = root === "emphasis";
  if (!color && !bold && !italic) return null;
  return { ...(color ? { color } : {}), ...(bold ? { fontWeight: "700" } : {}), ...(italic ? { fontStyle: "italic" } : {}) };
}
