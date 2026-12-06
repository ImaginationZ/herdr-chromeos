// The DOM Editor's highlighter (src/kit/syntax.js: herdr-app's syntect in
// WebAssembly, rust/syntax) on a short file per language family.
// fixtures/syntax-probe.json holds, per character, the semantic name it gets
// (K keyword, F function, T type, N number, O operator, C constant, S string,
// B comment, Y boolean, . plain, punctuation and variable included, which
// herdr-app's default colors leave plain). It is syntect's output, the code
// and grammars herdr-app runs; the Herdr app's screenshots in the reference
// container (dist/reference/s6-syn-*.png) agree, pixel by pixel where
// checked: a string's quotes, a comment's `//` and a float's `.` are plain,
// `Vec` in `Vec::new()` is a type (2026-12-05; the earlier hand reading of
// those screenshots took a word's color for each of its characters).
//
//   bun run build:syntax && bun test tests/kit/syntax.test.ts

import { beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { highlight, language, loadSyntax, styleOf } from "../../src/kit/syntax.js";
import probe from "./fixtures/syntax-probe.json";

const LETTER: Record<string, string> = { keyword: "K", function: "F", type: "T", number: "N", operator: "O", constant: "C", string: "S", comment: "B", boolean: "Y", variable: ".", punctuation: "." };

function letters(text: string, lang: string | null): string[] {
  const lines = text.split("\n");
  return highlight(text, lang).map((toks: [number, number, string][], n: number) => {
    const cells = [...lines[n]!].map((c) => (c === " " || c === "\t" ? " " : "."));
    for (const [a, b, name] of toks) for (let i = a; i < b; i++) if (cells[i] !== " ") cells[i] = LETTER[name] ?? "?";
    return cells.join("");
  }).slice(0, -1);
}

beforeAll(async () => {
  await loadSyntax(await readFile(join(import.meta.dir, "../../dist/herdr-syntax.wasm")));
});

describe("syntax: the semantic names herdr-app's files viewer shows", () => {
  for (const [file, { text, names }] of Object.entries(probe as Record<string, { text: string; names: string[] }>)) {
    test(file, () => {
      const lang = language(file.split(".").pop());
      expect(lang).not.toBeNull();
      expect(letters(text, lang)).toEqual(names);
    });
  }

  test("a language it does not know is plain; Markdown shows its structure", () => {
    expect(language("brainfuck")).toBeNull();
    expect(highlight("+[>+<-]\n", null)).toEqual([[], []]);
    expect(highlight("# Title\n- item `code`\n", "markdown")).toEqual([[[0, 7, "heading"]], [[0, 1, "list"], [7, 13, "code"]], []]);
  });

  test("styles: the mod's color for a name, else its root's, else syntax.rs's dark defaults", () => {
    expect(styleOf("keyword", { keyword: "#123456" })).toEqual({ color: "#123456" });
    expect(styleOf("string.escape", { string: "#00aa00" })).toEqual({ color: "#00aa00" });
    expect(styleOf("operator", {})).toEqual({ color: "#56b6c2" });
    expect(styleOf("variable", {})).toBeNull();
    expect(styleOf("heading", { keyword: "#aa00aa" })).toEqual({ color: "#aa00aa", fontWeight: "700" });
  });
});
