// Views of the spike's own that check the kit against GPUI's rules, one rule
// each, for mods.test.ts. They import the kit as the mods do.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { mountCopy } from "../../../src/kit/host.js";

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

export function probes(root, text, copies) {
  for (const [name, V] of Object.entries({ LineHeight, Truncate, Counter, Missing })) {
    const box = document.createElement("div");
    Object.assign(box.style, { ...text, padding: "8px", color: "#111" });
    root.append(box);
    copies[name] = mountCopy(box, V, { name, props: undefined });
  }
}
