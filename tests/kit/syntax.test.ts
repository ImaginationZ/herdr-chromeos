// The DOM Editor's tokenizer (src/kit/syntax.js) against herdr-app's syntect
// highlighter as the Herdr app draws it. fixtures/syntax-probe.json holds a
// short file per language family and, per character, the semantic name the
// Herdr app's files viewer colors it with (K keyword, F function, T type,
// N number, O operator, C constant, S string, B comment, Y boolean, . plain),
// read from its screenshots in the reference container
// (dist/reference/s6-syn-*.png, docs/herdr-parity.md).
//
//   bun test tests/kit/syntax.test.ts

import { describe, expect, test } from "bun:test";
import { highlight, language, styleOf } from "../../src/kit/syntax.js";
import probe from "./fixtures/syntax-probe.json";

const LETTER: Record<string, string> = { keyword: "K", function: "F", type: "T", number: "N", operator: "O", constant: "C", string: "S", comment: "B", boolean: "Y", variable: "." };

function letters(text: string, lang: string | null): string[] {
  const lines = text.split("\n");
  return highlight(text, lang).map((toks: [number, number, string][], n: number) => {
    const cells = [...lines[n]!].map((c) => (c === " " || c === "\t" ? " " : "."));
    for (const [a, b, name] of toks) for (let i = a; i < b; i++) if (cells[i] !== " ") cells[i] = LETTER[name] ?? "?";
    return cells.join("");
  }).slice(0, -1);
}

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
