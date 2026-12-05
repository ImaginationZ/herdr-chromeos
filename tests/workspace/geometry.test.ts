// The workspace's geometry and option sets (src/workspace/geometry.ts,
// options.ts), with herdr-app's tests at a5b0c75000d0 ported: pane_size.rs
// `a_single_pane_uses_the_resting_border_and_keeps_its_header`,
// `the_focus_line_can_show_only_in_an_unzoomed_split`; window.rs
// `going_back_into_a_split_column_takes_its_top_pane_whatever_the_fractions`,
// `directional_round_trips_return_to_the_recent_pane_in_either_split`, the
// direction checks of `pane_resize_checks_direction`; option_sets.rs
// `pane_corners_follow_the_selected_value`.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as L from "../../src/herdr/layout.ts";
import { Tab, pane } from "../../src/herdr/model.ts";
import { TabFrame, dragSizes, nearest, paneSize, placePopup, rememberPane, resizableDivider, resizeTarget, shares, type Bounds, type PaneFrame } from "../../src/workspace/geometry.ts";
import { hasOptionSets, projectOptions } from "../../src/workspace/options.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const r = (x: number, y: number, width: number, height: number): Bounds => ({ x, y, width, height });

describe("pane_size.rs", () => {
  test("a single pane uses the resting border and keeps its header", () => {
    const style: PaneFrame = { lone: true, focus_lone: false, focus: { width: 3, color: "accent" }, header: { height: 10, content: { mod: "pane" } } };
    const tab = Tab.new("tab", "", "a", "t1");
    const size = { width: 100, height: 80 };
    const focused = new Set(["a"]);
    const inner = (frame: TabFrame) => paneSize(tab.root, size, "a", frame, focused);

    let frame = TabFrame.of(style, 1, tab.shown())!;
    expect(frame.border(true)).toBeNull();
    expect(inner(frame)).toEqual({ width: 100, height: 70 });

    style.border = { width: 3, color: "border" };
    frame = TabFrame.of(style, 1, tab.shown())!;
    expect(frame.border(true)!.color).toBe("border");
    expect(inner(frame)).toEqual({ width: 94, height: 64 });

    delete style.focus_lone;
    frame = TabFrame.of(style, 1, tab.shown())!;
    expect(frame.border(true)!.color).toBe("accent");
    expect(inner(frame)).toEqual({ width: 94, height: 64 });
  });

  test("the focus line can show only in an unzoomed split", () => {
    const style: PaneFrame = { focus_lone: false, focus: { width: 3, color: "accent" } };
    const tab = Tab.new("tab", "", "a", "t1");
    expect(L.split(tab.root, "a", "row", pane("b", "t2"), "row")).toBe(true);
    const size = { width: 100, height: 80 };
    const focused = new Set(["a"]);
    const inner = (shown: L.Node, frame: TabFrame) => paneSize(shown, size, "a", frame, focused);

    let frame = TabFrame.of(style, 2, tab.shown())!;
    expect(frame.border(true)!.color).toBe("accent");
    expect(frame.border(false)).toBeNull();
    expect(inner(tab.shown(), frame)).toEqual({ width: 44, height: 74 });

    tab.zoomed = "a";
    frame = TabFrame.of(style, 2, tab.shown())!;
    expect(frame.border(true)).toBeNull();
    expect(inner(tab.shown(), frame)).toEqual(size);

    delete style.focus_lone;
    frame = TabFrame.of(style, 2, tab.shown())!;
    expect(frame.border(true)!.color).toBe("accent");
    expect(inner(tab.shown(), frame)).toEqual({ width: 94, height: 74 });
  });

  test("a lone pane without `lone` is not framed", () => {
    expect(TabFrame.of({ focus: { width: 1, color: "accent" } }, 1, Tab.new("t", "", "a", "t1").shown())).toBeNull();
  });

  test("shares honor fixed sizes, weights and min/max", () => {
    const kids = [{ id: "a", type: "block", size: { px: 100 } }, { id: "b", type: "block", size: { weight: 1 } }, { id: "c", type: "block", size: { weight: 3 }, max: 200 }] as L.Node[];
    // Grow factors stay normalized to the original siblings after one freezes, as flex layout does.
    expect(shares(kids, 500)).toEqual([100, 100, 200]);
    expect(shares(kids.slice(1, 2), 300)).toEqual([300]);
  });
});

describe("window.rs pane.go", () => {
  test("going back into a split column takes its top pane whatever the fractions", () => {
    const column = (): [string, Bounds][] => [["top", r(0, 0, 400, 300.4)], ["bottom", r(0, 300.4, 400, 300.6)]];
    expect(nearest(r(401, 0, 399, 601), "left", column(), [])).toBe("top");
    expect(nearest(r(401, 250, 399, 351), "left", column(), [])).toBe("bottom");
    expect(nearest(r(401, 250, 399, 351), "left", column(), ["top"])).toBe("top");
  });

  test("directional round trips return to the recent pane in either split", () => {
    const cases: [Bounds, Bounds, Bounds, string, string][] = [
      [r(0, 0, 400, 300.4), r(0, 300.4, 400, 300.6), r(401, 0, 399, 601), "right", "left"],
      [r(0, 0, 300.4, 400), r(300.4, 0, 300.6, 400), r(0, 401, 601, 399), "down", "up"],
    ];
    for (const [a, b, other, out, back] of cases) {
      const split = (): [string, Bounds][] => [["a", a], ["b", b]];
      expect(nearest(other, back, split(), [])).toBe("a");
      const history: string[] = [];
      for (const [id, bounds] of [["a", a], ["b", b], ["a", a]] as [string, Bounds][]) {
        rememberPane(history, id);
        expect(nearest(bounds, out, [["other", other]], history)).toBe("other");
        rememberPane(history, "other");
        expect(nearest(other, back, split(), history)).toBe(id);
        rememberPane(history, id);
      }
      expect(history.length).toBe(3);
      expect(nearest(other, out, split(), history)).toBeNull();
    }
  });
});

describe("window.rs dividers", () => {
  const split = () => {
    const tab = Tab.new("tb1", "", "p1", "t1");
    L.split(tab.root, "p1", "row", pane("p2", "t2"), "row");
    return tab.root;
  };

  test("pane.resize checks its direction and its pane", () => {
    const root = split();
    expect(() => resizeTarget(root, "p1", "sideways")).toThrow(/direction/);
    expect(() => resizeTarget(root, "nope", "left")).toThrow(/pane/);
    expect(resizeTarget(root, "p1", "down")).toBeNull();
    expect(resizeTarget(root, "p1", "right")).toMatchObject({ index: 0, a: "p1", axis: "row", sign: 1 });
    expect(resizeTarget(root, "p2", "left")).toMatchObject({ index: 0, a: "p1", sign: -1 });
    L.split(root, "p1", "column", pane("p3", "t3"), "col");
    expect(resizeTarget(root, "p1", "down")).toMatchObject({ container: "col", index: 0 });
    L.find(root, "col")!.hidden = true;
    expect(resizeTarget(root, "p2", "down")).toBeNull();
  });

  test("a drag moves weights in proportion, a fixed side in pixels, and stops at 24", () => {
    const row = { id: "r", type: "row", children: [{ id: "a", type: "block", size: { px: 200 } }, { id: "b", type: "block" }] } as L.Node;
    const [a, b, resize] = resizableDivider(row, 0)!;
    expect(resize).toBe("before");
    expect(dragSizes(a, b, resize, r(0, 0, 200, 10), r(200, 0, 300, 10), "row", 250.4)).toEqual({ a: { px: 250 } });
    const free = { id: "f", type: "block" } as L.Node;
    expect(dragSizes(free, b, "both", r(0, 0, 200, 10), r(200, 0, 200, 10), "row", 300)).toEqual({ a: { weight: 1.5 }, b: { weight: 0.5 } });
    expect(dragSizes(free, b, "both", r(0, 0, 200, 10), r(200, 0, 200, 10), "row", 1000)).toEqual({ a: { weight: (2 * 376) / 400 }, b: { weight: (2 * 24) / 400 } });
    expect(dragSizes(free, b, "both", r(0, 0, 20, 10), r(20, 0, 20, 10), "row", 30)).toBeNull();
    expect(resizableDivider({ ...row, resizable: false } as L.Node, 0)).toBeNull();
  });
});

describe("option_sets.rs", () => {
  const layout = (): Json => ({
    id: "root",
    type: "row",
    children: [
      { id: "main", type: "block", content: { tab: "active", pane: { gap: 1 } } },
      { id: "side", type: "block", hidden: true, content: { mod: "meter" } },
    ],
    options: {
      spacing: { kind: "choice", label: "Spacing", default: "tight", choices: [{ value: "tight", label: "Tight" }, { value: "wide", label: "Wide" }], set: { wide: { main: { content: { pane: { gap: 6 } } } } } },
      meter: { kind: "switch", label: "Meter", default: false, set: { on: { side: { hidden: false, size: { px: 160 } } } } },
    },
  });

  test("pane corners follow the selected value", () => {
    const source = layout();
    source.options.spacing.set.wide.main.content.pane.corners = { radii: [11, 8, 0, 4.25], outside: "chrome" };
    const shown = projectOptions(source, { spacing: "wide", meter: false })!;
    expect((L.find(shown, "main")!.content as Json).pane.corners.radii).toEqual([11, 8, 0, 4.25]);
    expect((L.find(shown, "main")!.content as Json).pane.gap).toBe(6);
    expect(projectOptions(source, { spacing: "tight", meter: false })).toEqual(source);
  });

  test("a switch's on value sets fields, keeping the node's children", () => {
    const shown = projectOptions(layout(), { spacing: "tight", meter: true })!;
    expect(L.find(shown, "side")).toMatchObject({ hidden: false, size: { px: 160 } });
    expect(L.children(shown).length).toBe(2);
    expect(hasOptionSets({ id: "x", type: "block" } as L.Node)).toBe(false);
  });

  test("main.json's option sets apply as written", () => {
    const main = JSON.parse(readFileSync(new URL("../../upstream/herdr-app/defaults/layouts/main.json", import.meta.url), "utf8"));
    expect(hasOptionSets(main)).toBe(true);
    for (const [key, option] of Object.entries(main.options as Record<string, Json>)) {
      if (!option.set) continue;
      for (const value of Object.keys(option.set)) {
        const v = option.kind === "switch" ? value === "on" : value;
        const shown = projectOptions(main, { [key]: v })!;
        for (const [id, fields] of Object.entries(option.set[value] as Record<string, Json>)) {
          const node = L.find(shown, id)! as Json;
          for (const [f, want] of Object.entries(fields as Record<string, Json>)) {
            if (want === null) expect(node[f]).toBeUndefined();
            else if (f === "content") expect(node.content).toMatchObject(want);
            else expect(node[f]).toEqual(want);
          }
        }
      }
    }
  });
});

// window.rs `position_popup` and its test `popup_at_right_edge_snaps_inside`
// (GPUI's `anchored()` with `snap_to_window_with_margin(8)`).
describe("a popup's place (position_popup)", () => {
  const win = { width: 800, height: 600 };
  test("popup_at_right_edge_snaps_inside: its right edge ends 8 px inside", () => {
    const p = placePopup({ x: 770, y: 100 }, { width: 220, height: 140 }, win);
    expect(p).toEqual({ x: 800 - 8 - 220, y: 100 });
  });
  test("a popup that fits stays at the point, even within 8 px of an edge", () => {
    expect(placePopup({ x: 300, y: 200 }, { width: 220, height: 140 }, win)).toEqual({ x: 300, y: 200 });
    expect(placePopup({ x: 576, y: 456 }, { width: 220, height: 140 }, win)).toEqual({ x: 576, y: 456 });
  });
  test("the point keeps 8 px from the top and left", () => {
    expect(placePopup({ x: 0, y: 0 }, { width: 220, height: 140 }, win)).toEqual({ x: 8, y: 8 });
    expect(placePopup({ x: 3, y: -20 }, { width: 220, height: 140 }, win)).toEqual({ x: 8, y: 8 });
  });
  test("pressed near the bottom (the footer's machine button): it rises to end 8 px above the bottom, at the press's x", () => {
    expect(placePopup({ x: 79, y: 784 }, { width: 220, height: 104 }, { width: 1280, height: 800 })).toEqual({ x: 79, y: 800 - 8 - 104 });
  });
  test("the bottom-right corner: both edges snap; it does not flip to the point's other side", () => {
    expect(placePopup({ x: 790, y: 590 }, { width: 220, height: 260 }, win)).toEqual({ x: 572, y: 332 });
  });
  test("wider or taller than the window: 8 px at the left and top", () => {
    expect(placePopup({ x: 400, y: 300 }, { width: 900, height: 700 }, win)).toEqual({ x: 8, y: 8 });
  });
});
