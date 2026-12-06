// Views of the spike's own that check the kit against GPUI's rules, one rule
// each, for mods.test.ts. They import the kit as the mods do.

import { View, div } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Scrollbar, Editor, EditorState } from "gpui-base";
import { asCopy, currentCopy, mountCopy } from "../../../src/kit/host.js";

const LONG = "a tab title much longer than its box";

// GPUI: a text line is phi (1.618) times its size high (TextStyle::default, line_height: phi()).
class LineHeight extends View {
  render() {
    return v_flex().id("lh").child(div().id("lh-13").text_size(13).child("Hg")).child(div().id("lh-16").child("Hg"));
  }
}

// GPUI: text_overflow is a text style, so a truncate() on an outer box ellipsizes text in an inner one.
class Truncate extends View {
  render() {
    return h_flex().id("tr").gap(8)
      .child(div().id("tr-own").w(90).truncate().child(LONG))
      .child(div().id("tr-inherited").w(90).truncate().child(div().id("tr-inner").child(LONG)))
      .child(div().id("tr-flex").w(90).truncate().child(h_flex().child(LONG)));
  }
}

// cx.notify(): a click changes the view's own state and asks for a render; a timer does the same.
class Counter extends View {
  init(_props, cx) {
    this.clicks = 0;
    this.ticks = 0;
    cx.timer.after(50, (cx) => { this.ticks++; cx.notify(); });
  }
  render() {
    return div().id("count").cursor_pointer().on_click((_e, cx) => { this.clicks++; cx.notify(); })
      .child(`clicks ${this.clicks} ticks ${this.ticks}`);
  }
}

// A method this subset lacks throws, naming it, rather than drawing something else.
class Missing extends View {
  render() {
    return div().id("missing").text_xs().child("never");
  }
}

// v_virtual_list: 1,000 rows of 20 px in a 200 px box; only those on screen are built, a render keeps the scroll.
class VirtualRows extends View {
  init() { this.renders = 0; this.asked = []; }
  render() {
    this.renders++;
    return div().id("vl-box").relative().h(200).w(240)
      .child(v_virtual_list("vl", 1000, 20, (i) => `row-${i}`, (range) => {
        this.asked.push([range.start, range.end]);
        return Array.from({ length: range.end - range.start }, (_, k) => div().id(`vl-${range.start + k}`).h_full().child(`row ${range.start + k}`));
      }).size_full())
      .child(Scrollbar.vertical("vl").absolute().inset_0());
  }
}

// The read-only Editor, as files opens it: numbered, highlighted lines in the font it is given.
const CODE = 'export async function f(x) {\n  // one\n  return "s" + 42;\n}\nclass A extends B {}\n' + Array.from({ length: 95 }, (_, i) => `const v${i} = ${i};`).join("\n");
class Code extends View {
  init() {
    this.code = EditorState.new({ language: "js", readonly: true, value: CODE,
      syntax: { keyword: "#aa00aa", string: "#00aa00", comment: "#888888", function: "#0000aa", type: "#aaaa00", number: "#aa0000" } });
  }
  render() {
    return div().id("code-box").h(160).w(360).flex().child(Editor.new(this.code).font_family("monospace").text_size(13).flex_1().min_h(0));
  }
}

// Text keeps its spaces (GPUI shapes them; CSS would collapse the leading ones), and wraps only without truncate().
class Spaces extends View {
  render() {
    return v_flex().id("sp").w(200)
      .child(div().id("sp-lead").child("    four"))
      .child(div().id("sp-trunc").truncate().child("  two then a long tail that is cut"));
  }
}

// After an await of a host call, the copy is still the copy (herdr-shell resumes its task as it).
class Resumes extends View {
  init(_props, cx) {
    this.seen = [];
    cx.spawn(async (cx) => {
      await cx.sleep(5);
      this.seen.push(currentCopy()?.props?.tag ?? null);
      await asCopy(new Promise((ok) => setTimeout(ok, 5)));
      this.seen.push(currentCopy()?.props?.tag ?? null);
      await new Promise((ok) => setTimeout(ok, 5)); // not a host call: no copy after it
      this.seen.push(currentCopy()?.props?.tag ?? null);
      cx.notify();
    });
  }
  render() { return div().id("rs").child(this.seen.join(",")); }
}

export function probes(root, text, copies) {
  for (const [name, V] of Object.entries({ LineHeight, Truncate, Counter, Missing, VirtualRows, Code, Spaces, Resumes })) {
    const box = document.createElement("div");
    Object.assign(box.style, { ...text, padding: "8px", color: "#111" });
    root.append(box);
    copies[name] = mountCopy(box, V, { name, props: name === "Resumes" ? { tag: "mine" } : undefined });
  }
}
