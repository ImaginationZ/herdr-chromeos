// Syntax highlighting for the DOM Editor (src/kit/editor.js), standing in
// for herdr-shell's syntect highlighter (herdr-app crates/herdr-shell/src/
// syntax.rs at a5b0c75000d0). herdr-app parses with Sublime grammars and maps
// each scope to a semantic name (`semantic_name`): comment, string,
// string.escape, number, boolean, operator, keyword, function, type,
// variable, constant, punctuation, and for Markdown heading, strong,
// emphasis, code, quote, list and link. This is a small tokenizer per
// language family that gives the same names to the same kinds of text; it
// knows less than a grammar (no nesting, no embedded languages), so a rare
// construct can get another color than in herdr-app. A language it does not
// know is drawn plain, as syntect draws a language it has no syntax for.
// The names follow what syntect's default grammars give, as seen in the Herdr
// app (docs/herdr-parity.md, The panels): operators (=, ===, +, typeof, new)
// are `operator`; a call, `new Foo` and `extends Base` are plain, only
// `class Name` is a type; a language's builtins (console.log, print, echo)
// are functions; primitive types (u8, int, string) are keywords.

const words = (s) => new Set(s.split(/\s+/).filter(Boolean));

const C_LIKE = {
  line: ["//"], block: [["/*", "*/"]], strings: ['"', "'"], operators: true,
};
const LANGS = {
  js: { ...C_LIKE, strings: ['"', "'", "`"], regex: true,
    keywords: words("break case catch class const continue debugger default do else export extends finally for function if import let return super switch throw try var while with yield static get set from as interface type enum implements declare readonly namespace abstract"),
    wordOperators: words("typeof instanceof new of in delete void"),
    constants: words("null undefined NaN Infinity"), variables: words("this"),
    supportTypes: words("console") },
  json: { line: [], block: [], strings: ['"'], keywords: words(""), constants: words("null true false") },
  rust: { ...C_LIKE, strings: ['"'], spacedOperators: true,
    keywords: words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return Self static struct super trait type unsafe use where while u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64 bool char str"),
    variables: words("self"), types: words("None Some Ok Err") },
  go: { ...C_LIKE, strings: ['"', "`", "'"],
    keywords: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 complex64 complex128 string bool byte rune error"),
    constants: words("nil iota true false") },
  c: { ...C_LIKE, preprocessor: true,
    keywords: words("auto break case char class const continue default delete do double else enum extern float for goto if inline int long namespace new private protected public register return short signed sizeof static struct switch template this throw try typedef typename union unsigned using virtual void volatile while bool final override package import extends implements interface abstract synchronized throws instanceof var val fun"),
    constants: words("NULL nullptr null") },
  python: { line: ["#"], block: [], strings: ['"""', "'''", '"', "'"],
    keywords: words("as assert async await break class continue def del elif else except finally for from global if import lambda nonlocal pass raise return try while with yield match case"),
    wordOperators: words("and or not is in"), operators: true, stringPrefixes: /^(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])$/,
    constants: words("None True False"), variables: words("self cls"),
    builtins: words("abs all any bool dict enumerate filter float format getattr hasattr input int isinstance iter len list map max min next open print range repr reversed set setattr sorted str sum super tuple type zip") },
  shell: { line: ["#"], block: [], strings: ['"', "'"], dollar: true, noNumbers: true, operators: true,
    keywords: words("if then else elif fi for while until do done case esac in function return export local readonly declare unset shift exit break continue select time"),
    builtins: words("alias bg cd command echo eval exec fg getopts hash jobs kill printf pwd read set source test trap type ulimit umask wait") },
  yaml: { line: ["#"], block: [], strings: ['"', "'"], keys: true, keywords: words(""), constants: words("null ~"), booleans: words("true false yes no on off") },
  css: { line: [], block: [["/*", "*/"]], strings: ['"', "'"], css: true, keywords: words("") },
  html: { html: true },
  markdown: { markdown: true },
};
const ALIAS = {
  js: "js", javascript: "js", jsx: "js", mjs: "js", cjs: "js", ts: "js", tsx: "js", mts: "js", cts: "js", typescript: "js",
  json: "json", jsonc: "json", json5: "json",
  rs: "rust", rust: "rust", go: "go", golang: "go",
  c: "c", h: "c", cc: "c", cpp: "c", cxx: "c", hpp: "c", hh: "c", java: "c", kt: "c", kotlin: "c", cs: "c", swift: "c", scala: "c", dart: "c", zig: "c",
  py: "python", python: "python", pyi: "python",
  sh: "shell", bash: "shell", zsh: "shell", shell: "shell", fish: "shell", ksh: "shell",
  yaml: "yaml", yml: "yaml", toml: "yaml", ini: "yaml", cfg: "yaml", conf: "yaml",
  css: "css", scss: "css", less: "css",
  html: "html", htm: "html", xml: "html", svg: "html", vue: "html", svelte: "html",
  md: "markdown", markdown: "markdown", mdx: "markdown",
};

/** The language family for a name or extension (syntect's find_syntax_by_token, then by_extension); null if none. */
export const language = (name) => ALIAS[String(name ?? "").toLowerCase()] ?? null;

const IDENT = /[A-Za-z_$][\w$]*/y;
// Symbol operators, longest first; a language drops those its grammar calls punctuation.
const OPERATOR = /(?:>>>=?|===|!==|\*\*=?|<<=?|>>=?|&&=?|\|\|=?|\?\?=?|\?\.|->|=>|:=|\+\+|--|[-+*\/%=<>!&|^~]=?|\?|;|\[|\])/y;
const SHELL_OPS = /^(?:=|\||\|\||&&|&|;|>|>>|<|\*|\[|\])$/;
const NUMBER = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)[a-zA-Z]*/y;

/**
 * Tokens of every line of `text`: one array per line of [start, end, name]
 * (offsets within the line). State (an open block comment or string) runs
 * across lines, as a grammar's does.
 */
export function highlight(text, lang) {
  const lines = text.split("\n");
  const L = LANGS[lang];
  if (!L) return lines.map(() => []);
  if (L.markdown) return lines.map(markdownLine);
  if (L.html) return htmlLines(lines);
  const out = [];
  let open = null; // { end: "*/" | quote, name }
  for (const line of lines) {
    const toks = [];
    let i = 0;
    const push = (a, b, name) => b > a && toks.push([a, b, name]);
    if (open) {
      const at = line.indexOf(open.end);
      if (at < 0) { push(0, line.length, open.name); out.push(toks); continue; }
      push(0, at + open.end.length, open.name);
      i = at + open.end.length;
      open = null;
    }
    let prev = ""; // the last word, for `function name` and `class Name`
    let lineStart = true;
    while (i < line.length) {
      const ch = line[i];
      if (ch === " " || ch === "\t") { i++; continue; }
      const rest = line.slice(i);
      if (L.preprocessor && lineStart && ch === "#") { push(i, line.length, "keyword"); break; }
      const lc = L.line.find((p) => rest.startsWith(p) && !(lang === "shell" && i > 0 && /\S/.test(line[i - 1])));
      if (lc) { push(i, line.length, "comment"); break; }
      const bc = (L.block ?? []).find(([s]) => rest.startsWith(s));
      if (bc) {
        const end = line.indexOf(bc[1], i + bc[0].length);
        if (end < 0) { push(i, line.length, "comment"); open = { end: bc[1], name: "comment" }; break; }
        push(i, end + bc[1].length, "comment");
        i = end + bc[1].length;
        continue;
      }
      const q = L.strings.find((s) => rest.startsWith(s));
      if (q) {
        let j = i + q.length;
        while (j < line.length) {
          if (line[j] === "\\" && !(lang === "shell" && q === "'")) { j += 2; continue; }
          if (line.startsWith(q, j)) break;
          j++;
        }
        const closed = j < line.length;
        const end = closed ? j + q.length : line.length;
        // A YAML or JSON key is a string too (syntect: meta.mapping.key string).
        push(i, end, "string");
        if (!closed && (q.length === 3 || q === "`")) open = { end: q, name: "string" };
        i = end;
        prev = "";
        lineStart = false;
        continue;
      }
      if (L.dollar && ch === "$") {
        const m = /\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9#?@*$!-])/y;
        m.lastIndex = i;
        const r = m.exec(line);
        if (r) { push(i, i + r[0].length, "variable"); i += r[0].length; continue; }
      }
      if (!L.noNumbers && (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(line[i + 1] ?? "")))) {
        NUMBER.lastIndex = i;
        const r = NUMBER.exec(line);
        if (r && !/[\w$]/.test(line[i - 1] ?? "")) {
          // CSS: 4px is a number and a unit (keyword.other.unit).
          const unit = L.css ? /[a-zA-Z%]+$/.exec(r[0])?.[0] ?? "" : "";
          push(i, i + r[0].length - unit.length, "number");
          push(i + r[0].length - unit.length, i + r[0].length, "keyword");
          i += r[0].length; lineStart = false; continue;
        }
      }
      if (L.css && ch === "#" && !lineStart) {
        const r = /#[0-9a-fA-F]{3,8}\b/y;
        r.lastIndex = i;
        const m = r.exec(line);
        if (m) { push(i, i + m[0].length, "constant"); i += m[0].length; continue; }
      }
      if (L.operators) {
        OPERATOR.lastIndex = i;
        const op = OPERATOR.exec(line)?.[0];
        const spaced = !L.spacedOperators || (/\s/.test(line[i - 1] ?? " ") && /\s/.test(line[i + (op?.length ?? 0)] ?? " "));
        const kept = lang === "shell" ? SHELL_OPS.test(op ?? "") : op !== ";" && op !== "[" && op !== "]";
        if (op && op !== "?." && op !== "->" && kept && spaced) {
          push(i, i + op.length, op === "=>" && lang === "js" ? "keyword" : "operator");
          i += op.length;
          prev = "";
          lineStart = false;
          // A shell assignment's value is a string (a=1).
          if (lang === "shell" && op === "=" && /(?:^|[\s;&|{(])[A-Za-z_]\w*$/.test(line.slice(0, i - 1))) {
            const v = /[^\s;&|$'"`()]+/y;
            v.lastIndex = i;
            const m = v.exec(line);
            if (m) { push(i, i + m[0].length, "string"); i += m[0].length; }
          }
          continue;
        }
      }
      if (L.css && ch === "@" && i === 0) { // an at-rule; inside a block syntect leaves it plain
        IDENT.lastIndex = i + 1;
        const r = IDENT.exec(line);
        if (r) { push(i, i + 1 + r[0].length, "keyword"); i += 1 + r[0].length; continue; }
      }
      IDENT.lastIndex = i;
      const id = /[A-Za-z_$]/.test(ch) ? IDENT.exec(line) : null;
      if (id) {
        const w = id[0];
        const end = i + w.length;
        const after = line.slice(end).trimStart();
        // A JS method's definition (constructor() {, async run(x) {): its name, and its async, are functions.
        const method = lang === "js" && /^\s*(?:async\s+|static\s+|get\s+|set\s+)*[\w$]+\s*\([^()]*\)\s*\{/.test(line) && /^[\s\w$]*$/.test(line.slice(0, i));
        let name = null;
        if (L.css) name = lineStart && after.startsWith(":") && !after.startsWith("::") && !/\{\s*$/.test(line) ? "type" : null;
        else if (L.keys && lineStart && after.startsWith(":")) name = null;
        else if (L.constants?.has(w)) name = "constant";
        else if (w === "true" || w === "false") name = "boolean";
        else if (L.variables?.has(w)) name = "variable";
        else if (L.stringPrefixes?.test(w) && L.strings.some((q) => line.startsWith(q, end))) name = "keyword"; // f"…", r'…'
        else if (L.wordOperators?.has(w)) name = "operator";
        else if (method && (w === "async" || (after.startsWith("(") && !L.keywords.has(w)))) name = "function";
        else if (L.keywords.has(w)) name = "keyword";
        else if (L.types?.has(w) || L.supportTypes?.has(w)) name = "type";
        else if (L.supportTypes?.has(prev) && line[i - 1] === ".") name = "function"; // console.log
        else if (L.builtins?.has(w) && (lang === "shell" ? lineStart || /(?:[;&|(]|\b(?:then|do|else))\s*$/.test(line.slice(0, i)) : after.startsWith("("))) name = "function";
        else if (/^(function|fn|func|def)$/.test(prev)) name = "function";
        else if (lang === "js" && /^(const|let|var)$/.test(prev) && /^=\s*(?:async\s+)?(?:function\b|(?:\([^()]*\)|[\w$]+)\s*=>)/.test(after)) name = "function"; // const f = (x) =>
        else if (prev === "class") name = "type";
        else if (lang === "go" && after.startsWith("(") && /^\s*func\s*\([^)]*\)\s*$/.test(line.slice(0, i))) name = "function"; // a method: func (s *S) M(
        else if (lang === "shell" && lineStart && after.startsWith("()")) name = "function"; // f() {
        if (lang === "js" && w === "super") name = "function";
        if (name && name !== "variable") push(i, end, name);
        prev = w;
        i = end;
        lineStart = false;
        continue;
      }
      prev = ch === "." && L.supportTypes?.has(prev) ? prev : "";
      i++;
      lineStart = false;
    }
    out.push(toks);
  }
  return out;
}

// Markdown, line by line (syntax.rs markup_name): a heading, a quote, a list
// marker, and inline code, strong, emphasis and links.
function markdownLine(line) {
  const toks = [];
  if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) return [[0, line.length, "heading"]];
  if (/^\s{0,3}>/.test(line)) return [[0, line.length, "quote"]];
  const list = /^\s*([-*+]|\d+[.)])\s/.exec(line);
  let from = 0;
  if (list) { const s = line.indexOf(list[1]); toks.push([s, s + list[1].length, "list"]); from = s + list[1].length; }
  const re = /(`+)(.+?)\1|\*\*(.+?)\*\*|__(.+?)__|(?<![\w*])\*(?!\s)(.+?)\*(?!\w)|(?<!\w)_(?!\s)(.+?)_(?!\w)|\]\(([^)\s]+)\)/g;
  re.lastIndex = from;
  for (const m of line.matchAll(re)) {
    if (m.index < from) continue;
    const a = m.index, b = a + m[0].length;
    if (m[1]) toks.push([a, b, "code"]);
    else if (m[3] !== undefined || m[4] !== undefined) toks.push([a, b, "strong"]);
    else if (m[5] !== undefined || m[6] !== undefined) toks.push([a, b, "emphasis"]);
    else if (m[7]) toks.push([a + 2, b - 1, "link"]);
  }
  return toks.sort((x, y) => x[0] - y[0]);
}

// HTML and XML: comments, tag names (plain, as syntect's entity.name.tag has no name), attribute values.
function htmlLines(lines) {
  let inComment = false;
  return lines.map((line) => {
    const toks = [];
    let i = 0;
    if (inComment) {
      const e = line.indexOf("-->");
      if (e < 0) return [[0, line.length, "comment"]];
      toks.push([0, e + 3, "comment"]);
      i = e + 3;
      inComment = false;
    }
    while (i < line.length) {
      if (line.startsWith("<!--", i)) {
        const e = line.indexOf("-->", i + 4);
        if (e < 0) { toks.push([i, line.length, "comment"]); inComment = true; break; }
        toks.push([i, e + 3, "comment"]);
        i = e + 3;
        continue;
      }
      if (line[i] === "<") {
        const close = line.indexOf(">", i);
        const end = close < 0 ? line.length : close + 1;
        const tag = line.slice(i, end);
        for (const m of tag.matchAll(/=\s*("[^"]*"?|'[^']*'?)/g)) {
          const a = i + m.index + m[0].indexOf(m[1]);
          toks.push([a, a + m[1].length, "string"]);
        }
        const p = /^<\/?\s*/.exec(tag)[0].length;
        toks.unshift([i, i + p, "punctuation"]);
        i = end;
        continue;
      }
      i++;
    }
    return toks.sort((x, y) => x[0] - y[0]);
  });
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
