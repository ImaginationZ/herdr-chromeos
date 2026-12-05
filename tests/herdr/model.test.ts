// Ported from herdr-app (a5b0c75000d0) src/model.rs, src/layout.rs and
// src/mirror.rs tests, one for one where the TypeScript port has the code.
import { describe, expect, test } from "bun:test";
import * as L from "../../src/herdr/layout.ts";
import type { Node } from "../../src/herdr/layout.ts";
import { Model, Tab, addresses, folderName } from "../../src/herdr/model.ts";
import { View, capture, qualify, readDocument, replace } from "../../src/herdr/mirror.ts";

const term = (id: string): Node => L.block(id, { terminal: id });
const tabIds = (m: Model, s = "s1") => m.space(s)!.tabs.map((c) => c.id);
const paneOrder = (m: Model, tab: string) => L.panes(m.tab(tab)!.root).map((n) => n.id);

function modelWithOne() {
  const m = new Model();
  m.addSpace("p1", "api", "/src/api", Tab.new("c1", "fix login", "x1", "t1"));
  return m;
}

function threePanesAndAnotherTab() {
  const m = modelWithOne();
  m.split("x1", "row", "x2", "t2");
  m.split("x2", "row", "x3", "t3");
  m.addTab("p1", Tab.new("c2", "docs", "x4", "t4"));
  m.selectTab("c1");
  m.focusPane("x1");
  return m;
}

describe("model.rs", () => {
  test("folders name as in Herdr on every system", () => {
    expect(folderName("/home/can", "/home/can")).toBe("~");
    expect(folderName("/home/can/", "/home/can")).toBe("~");
    expect(folderName("/Users/can/Projects/herdr", "/Users/can")).toBe("herdr");
    expect(folderName("/", "/home/can")).toBe("/");
    expect(folderName("", "/home/can")).toBe("~");
    expect(folderName("C:\\Users\\can\\src\\api", "C:\\Users\\can")).toBe("api");
    expect(folderName("\\\\?\\C:\\Users\\can\\src\\api\\", "C:\\Users\\can")).toBe("api");
    expect(folderName("C:/Users/can/src/web", "C:\\Users\\can")).toBe("web");
  });

  test("unnamed spaces follow their first terminal and tabs count", () => {
    const m = new Model();
    m.addSpace("p1", "", "/home/me", Tab.new("c1", "", "x1", "t1"));
    m.addTab("p1", Tab.new("c2", "review", "x2", "t2"));
    m.addTab("p1", Tab.new("c3", "", "x3", "t3"));
    const p = m.space("p1")!;
    expect(m.spaceName(p, "/home/me")).toBe("~");
    m.paneFolders.set("x1", "/src/notes");
    expect(m.spaceName(p, "/home/me")).toBe("notes");
    m.folderInfo.set("t1", { top: "/src/herdr", branch: "main" });
    expect(m.spaceName(p, "/home/me")).toBe("herdr");
    expect(p.tabs.map((c) => Model.tabName(p, c))).toEqual(["1", "review", "3"]);
    p.name = "api";
    expect(m.spaceName(p, "/home/me")).toBe("api");
  });

  test("alerts follow Herdr", () => {
    const alert = Model.alert;
    expect(alert("working", "blocked", true)).toBe("blocked");
    expect(alert("blocked", "error", false)).toBeNull();
    expect(alert("working", "idle", false)).toBe("done");
    expect(alert("blocked", "done", false)).toBe("done");
    expect(alert("working", "idle", true)).toBeNull();
    expect(alert(null, "idle", false)).toBeNull();
    expect(alert("working", null, false)).toBeNull();
  });

  test("only our own agents alert", () => {
    const m = modelWithOne();
    expect(m.alertFor("t1", false, "working", "done", false)).toBe("done");
    expect(m.alertFor("vps/t7", false, "working", "done", false)).toBeNull();
    expect(m.alertFor("t9", false, "working", "blocked", false)).toBeNull();
    expect(m.alertFor("t1", true, "working", "blocked", false)).toBeNull();
  });

  test("tab.move refuses panes and containers and leaves the tabs alone", () => {
    const m = new Model();
    m.addSpace("s1", "api", "/src", Tab.new("c1", "", "x1", "t1"));
    m.split("x1", "column", "x2", "t2");
    m.addTab("s1", Tab.new("c2", "", "x3", "t3"));
    const inner = L.children(m.tab("c1")!.root)[0]!;
    expect(L.isPane(inner) || inner.id === "c1").toBe(false);
    for (const id of ["x1", "x3", inner.id, "s1", "nope"]) {
      expect(m.moveTab(id, 2)).toBe(false);
      expect(tabIds(m)).toEqual(["c1", "c2"]);
    }
    expect(m.moveTab("c2", 1)).toBe(true);
    expect(tabIds(m)).toEqual(["c2", "c1"]);
    expect(m.moveTab("c2", 9)).toBe(true);
    expect(tabIds(m)).toEqual(["c1", "c2"]);
  });

  test("shiftTab steps over the shown tabs and wraps", () => {
    const m = new Model();
    m.addSpace("s1", "api", "/src", Tab.new("c1", "", "x1", "t1"));
    for (const [c, x] of [["c2", "x2"], ["c3", "x3"], ["c4", "x4"]] as const) m.addTab("s1", Tab.new(c, "", x, "t"));
    // addTab puts each after the selected one: c1, c2, c3, c4.
    expect(m.shiftTab("c2", 1)).toBe(true);
    expect(tabIds(m)).toEqual(["c1", "c3", "c2", "c4"]);
    expect(m.shiftTab("c2", -1)).toBe(true);
    expect(tabIds(m)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(m.shiftTab("c4", 1)).toBe(true);
    expect(tabIds(m)).toEqual(["c4", "c1", "c2", "c3"]);
    expect(m.shiftTab("c4", -1)).toBe(true);
    expect(tabIds(m)).toEqual(["c1", "c2", "c3", "c4"]);
    m.space("s1")!.tabs[2]!.settled = 1;
    expect(m.shiftTab("c2", 1)).toBe(true);
    expect(tabIds(m)).toEqual(["c1", "c3", "c4", "c2"]);
    expect(m.shiftTab("c2", 0)).toBe(true);
    expect(tabIds(m)).toEqual(["c1", "c3", "c4", "c2"]);
    expect(m.shiftTab("c2", 1)).toBe(true);
    expect(tabIds(m)).toEqual(["c2", "c1", "c3", "c4"]);
    expect(m.shiftTab("c3", -1)).toBe(true);
    expect(tabIds(m)).toEqual(["c2", "c3", "c1", "c4"]);
    expect(m.shiftTab("c4", 7)).toBe(true);
    expect(tabIds(m)).toEqual(["c4", "c2", "c3", "c1"]);
    expect(m.shiftTab("c4", Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(m.shiftTab("c4", Number.MIN_SAFE_INTEGER)).toBe(true);
    expect(m.shiftTab("x1", 1)).toBe(false);
    expect(m.shiftTab("nope", 1)).toBe(false);
  });

  test("unshown spaces and unselected tabs keep what is shown", () => {
    const m = new Model();
    m.addSpaceUnshown("p1", "", "/a", Tab.new("c1", "", "x1", "t1"));
    expect(m.active).toBe("p1");
    m.addSpaceUnshown("p2", "", "/b", Tab.new("c2", "", "x2", "t2"));
    expect(m.active).toBe("p1");
    expect(m.space("p2")!.active).toBe("c2");
    expect(m.addTabUnselected("p1", Tab.new("c3", "", "x3", "t3"))).toBe(true);
    expect(m.addTabUnselected("p2", Tab.new("c4", "", "x4", "t4"))).toBe(true);
    expect(m.activeTab()?.id).toBe("c1");
    expect(m.space("p2")!.active).toBe("c2");
    expect(m.addTabUnselected("p1", Tab.new("c5", "", "x5", "t5"))).toBe(true);
    expect(m.space("p1")!.tabs.map((c) => c.id)).toEqual(["c1", "c3", "c5"]);
    expect(m.activeTab()?.id).toBe("c1");
    const stale = new Model();
    stale.active = "gone";
    stale.addSpaceUnshown("p9", "", "/c", Tab.new("c9", "", "x9", "t9"));
    expect(stale.active).toBe("p9");
  });

  test("settling the shown tab hands over and showing it brings it back", () => {
    const m = modelWithOne();
    m.addTab("p1", Tab.new("c2", "docs", "x2", "t2"));
    m.selectTab("c1");
    expect(m.settle("c1", 5)).toBe(true);
    expect(m.activeTab()?.id).toBe("c2");
    expect(m.tab("c1")!.settled).toBe(5);
    expect(m.settle("c2", 6)).toBe(true);
    expect(m.activeTab()?.id).toBe("c2");
    m.selectTab("c1");
    expect(m.tab("c1")!.settled).toBeNull();
  });

  test("closing the last pane closes tab then space and remembers it", () => {
    const m = modelWithOne();
    m.addTab("p1", Tab.new("c2", "docs", "x2", "t2"));
    m.addSpace("p2", "web", "/src/web", Tab.new("c3", "deploy", "x3", "t3"));
    expect(m.active).toBe("p2");
    expect(m.removePane("x3")).toEqual([true, true]);
    expect(m.active).toBe("p1");
    expect(m.recent).toEqual([{ name: "web", folder: "/src/web" }]);
    expect(m.removePane("x2")).toEqual([true, false]);
    expect(m.activeTab()?.id).toBe("c1");
    m.addSpace("p4", "web", "/src/web", Tab.new("c4", "x", "x4", "t4"));
    expect(m.recent).toEqual([]);
  });

  test("a mod is a pane beside terminals", () => {
    const m = modelWithOne();
    expect(m.splitWith("x1", "row", L.block("x2", { mod: "markdown", props: { file: "README.md" } }))).toBe(true);
    const c = m.tab("c1")!;
    expect(L.panes(c.root).length).toBe(2);
    expect(c.focused).toBe("x2");
    expect(m.addressOf("x2")).toBeNull();
    expect(m.removePane("x1")).toEqual([false, false]);
    expect(L.panes(m.tab("c1")!.root).length).toBe(1);
  });

  test("pane moves preserve terminals and focus for swap and every edge", () => {
    for (const edge of [null, "left", "right", "top", "bottom"] as const) {
      const m = modelWithOne();
      m.split("x1", "row", "x2", "t2");
      m.split("x2", "column", "x3", "t3");
      expect(m.movePane("x1", "x3", edge)).toBe(true);
      expect(m.focusedPane()).toBe("x1");
      for (const [p, a] of [["x1", "t1"], ["x2", "t2"], ["x3", "t3"]]) expect(m.addressOf(p!)).toBe(a!);
      const root = m.activeTab()!.root;
      expect(L.panes(root).length).toBe(3);
      if (edge) {
        const parent = L.parentOf(root, "x1")!;
        expect(L.axis(parent)).toBe(edge === "left" || edge === "right" ? "row" : "column");
        const ids = L.children(parent).map((n) => n.id);
        const [s, t] = [ids.indexOf("x1"), ids.indexOf("x3")];
        expect(s < t).toBe(edge === "left" || edge === "top");
        expect(Math.abs(s - t)).toBe(1);
      }
    }
  });

  test("cross-axis pane moves split equally, not with the old slot size", () => {
    for (const size of [{ weight: 0.5 }, { px: 200 }]) {
      const m = modelWithOne();
      m.split("x1", "row", "x2", "t2");
      L.find(m.tabOf("x2")!.root, "x2")!.size = size;
      expect(m.movePane("x2", "x1", "bottom")).toBe(true);
      const parent = L.parentOf(m.activeTab()!.root, "x2")!;
      expect(L.children(parent)[0]!.size).toBeUndefined();
      expect(L.children(parent)[1]!.size).toBeUndefined();
    }
  });

  test("invalid pane moves leave the model alone", () => {
    const m = modelWithOne();
    m.addTab("p1", Tab.new("c2", "docs", "x2", "t2"));
    const before = JSON.stringify(m.spaces);
    for (const [s, t] of [["x1", "x1"], ["x1", "missing"], ["missing", "x1"], ["x1", "x2"], ["c1", "x1"]]) {
      expect(m.movePane(s!, t!, null)).toBe(false);
      expect(JSON.stringify(m.spaces)).toBe(before);
    }
  });

  test("new tabs go after the selected one", () => {
    const m = modelWithOne();
    m.addTab("p1", Tab.new("c2", "b", "x2", "t2"));
    m.selectTab("c1");
    m.addTab("p1", Tab.new("c3", "c", "x3", "t3"));
    expect(m.spaces[0]!.tabs.map((c) => c.id)).toEqual(["c1", "c3", "c2"]);
    expect(m.activeTab()?.id).toBe("c3");
  });

  test("swapping panes by id trades places and keeps focus on the same id", () => {
    const m = threePanesAndAnotherTab();
    expect(m.swapPanes("x1", "x3")).toBeNull();
    expect(paneOrder(m, "c1")).toEqual(["x3", "x2", "x1"]);
    expect(m.focusedPane()).toBe("x1");
    expect(m.addressOf("x1")).toBe("t1");
    expect(m.swapPanes("x2", "x3")).toBeNull();
    expect(paneOrder(m, "c1")).toEqual(["x2", "x3", "x1"]);
    expect(m.focusedPane()).toBe("x1");
  });

  test("swapping panes by id refuses each bad pair without changes", () => {
    const m = threePanesAndAnotherTab();
    for (const [p, t, error] of [
      ["nope", "x2", 'no pane "nope"'],
      ["x1", "nope", 'no target pane "nope"'],
      ["x1", "x1", "pane.swap target is the pane itself"],
      ["x1", "x4", 'pane.swap target "x4" is in another tab'],
    ]) {
      expect(m.swapPanes(p!, t!)).toBe(error!);
      expect(paneOrder(m, "c1")).toEqual(["x1", "x2", "x3"]);
      expect(paneOrder(m, "c2")).toEqual(["x4"]);
      expect(m.focusedPane()).toBe("x1");
    }
  });

  test("swapping refuses a container as pane or target", () => {
    const m = threePanesAndAnotherTab();
    const container = m.tab("c1")!.root.id;
    expect(m.swapPanes(container, "x1")).toBe(`no pane ${JSON.stringify(container)}`);
    expect(m.swapPanes("x1", container)).toBe(`no target pane ${JSON.stringify(container)}`);
    expect(paneOrder(m, "c1")).toEqual(["x1", "x2", "x3"]);
  });

  test("splits focus the new pane and closing it moves focus", () => {
    const m = modelWithOne();
    expect(m.split("x1", "row", "x9", "t9")).toBe(true);
    expect(m.focusedPane()).toBe("x9");
    expect(m.removePane("x9")).toEqual([false, false]);
    expect(m.focusedPane()).toBe("x1");
    expect(m.activeTab()!.root.id).toBe("c1");
  });

  test("closing the focused pane goes back to the one before", () => {
    const m = modelWithOne();
    m.split("x1", "row", "x2", "t2");
    m.split("x2", "row", "x3", "t3");
    m.removePane("x3");
    expect(m.focusedPane()).toBe("x2");
    m.split("x2", "row", "x4", "t4");
    m.focusPane("x1");
    m.focusPane("x4");
    m.removePane("x4");
    expect(m.focusedPane()).toBe("x1");
    m.split("x2", "row", "x5", "t5");
    m.focusPane("x2");
    m.removePane("x5");
    m.removePane("x2");
    expect(m.focusedPane()).toBe("x1");
  });

  test("finishes you did not watch are done until seen", () => {
    const m = modelWithOne();
    m.setWord("t1", "working", "claude", false);
    expect(m.status("t1")).toBe("working");
    m.setWord("t1", "idle", null, false);
    expect(m.status("t1")).toBe("done");
    expect(m.rollup(m.allAddresses())).toBe("done");
    m.markSeen(["t1"]);
    expect(m.status("t1")).toBe("idle");
    m.setWord("t1", "working", null, true);
    m.setWord("t1", "done", null, true);
    expect(m.status("t1")).toBe("idle");
    m.setWord("t1", "blocked", null, true);
    expect(m.rollup(m.allAddresses())).toBe("blocked");
  });

  test("a shared seen turn decides over this screen", () => {
    const m = modelWithOne();
    m.setWord("t1", "working", null, true);
    m.setWord("t1", "idle", null, true);
    expect(m.status("t1")).toBe("idle");
    expect(m.setTurn("t1", 3, 2)).toBe(true);
    expect(m.status("t1")).toBe("done");
    expect(m.setTurn("t1", 3, 2)).toBe(false);
    m.setWord("t1", "working", null, false);
    m.setWord("t1", "idle", null, false);
    m.setTurn("t1", 4, 4);
    expect(m.status("t1")).toBe("idle");
    m.setWord("t1", "blocked", null, false);
    expect(m.status("t1")).toBe("blocked");
    m.setWord("t1", "idle", null, false);
    m.setTurn("t1", 5, null);
    expect(m.status("t1")).toBe("done");
  });

  test("focusing another pane in a zoomed tab moves the zoom", () => {
    const m = modelWithOne();
    expect(m.split("x1", "row", "x2", "t2")).toBe(true);
    m.tab("c1")!.zoomed = "x2";
    expect(m.focusPane("x1")).toBe(true);
    expect(m.tab("c1")!.zoomed).toBe("x1");
    m.tab("c1")!.zoomed = null;
    expect(m.focusPane("x2")).toBe(true);
    expect(m.tab("c1")!.zoomed).toBeNull();
  });

  test("zooming a pane focuses it", () => {
    const m = modelWithOne();
    expect(m.toggleZoom("x1")).toBe(false);
    expect(m.split("x1", "row", "x2", "t2")).toBe(true);
    expect(m.focusPane("x2")).toBe(true);
    expect(m.toggleZoom("x1")).toBe(true);
    expect(m.tab("c1")!.zoomed).toBe("x1");
    expect(m.focusedPane()).toBe("x1");
    expect(m.tab("c1")!.before).toEqual(["x2"]);
    expect(m.toggleZoom("x1")).toBe(false);
    expect(m.tab("c1")!.zoomed).toBeNull();
    expect(m.focusedPane()).toBe("x1");
  });

  test("a tab left with one pane is not zoomed", () => {
    const m = modelWithOne();
    m.split("x1", "row", "x2", "t2");
    m.split("x2", "row", "x3", "t3");
    expect(m.toggleZoom("x1")).toBe(true);
    m.removePane("x3");
    expect(m.tab("c1")!.zoomed).toBe("x1");
    m.removePane("x2");
    expect(m.tab("c1")!.zoomed).toBeNull();
  });

  test("focus follows panes across tabs and spaces", () => {
    const m = modelWithOne();
    m.addTab("p1", Tab.new("c2", "b", "x2", "t2"));
    expect(m.focusedPane()).toBe("x2");
    m.addSpace("p2", "web", "/w", Tab.new("c3", "c", "x3", "t3"));
    expect(m.focusPane("x1")).toBe(true);
    expect(m.active).toBe("p1");
    expect(m.focusedPane()).toBe("x1");
    expect(addresses(m.activeTab()!.shown())).toEqual(["t1"]);
  });
});

describe("layout.rs", () => {
  test("splits reuse a same-axis parent and wrap otherwise", () => {
    const n: Node = { id: "tab", type: "stack", children: [term("a")] };
    expect(L.split(n, "a", "row", term("b"), "r1")).toBe(true);
    expect(L.children(L.find(n, "r1")!).length).toBe(2);
    expect(L.split(n, "b", "row", term("c"), "unused")).toBe(true);
    expect(L.children(L.find(n, "r1")!).length).toBe(3);
    expect(L.split(n, "c", "column", term("d"), "c1")).toBe(true);
    expect(L.children(L.find(n, "c1")!).map((x) => x.id)).toEqual(["c", "d"]);
    expect(L.terminals(n).map((t) => t.id)).toEqual(["a", "b", "c", "d"]);
  });

  test("closing a split gives its share back to the pane it came from", () => {
    const w = (n: Node, id: string) => L.find(n, id)?.size?.weight ?? 1;
    const n = L.container("tab", "row", [{ ...term("a"), size: { weight: 0.7 } }, { ...term("b"), size: { weight: 0.3 } }]);
    L.split(n, "b", "row", term("c"), "unused");
    L.remove(n, "c");
    expect([w(n, "a"), w(n, "b")]).toEqual([0.7, 0.3]);
    L.split(n, "a", "row", term("d"), "unused");
    L.remove(n, "a");
    expect([w(n, "d"), w(n, "b")]).toEqual([0.7, 0.3]);
  });

  test("removing collapses single children but keeps stacks and the root", () => {
    const tab = L.container("t1", "row", [term("a"), term("b")]);
    const n: Node = { id: "tabs", type: "stack", children: [tab, term("solo")], active: "solo" };
    L.remove(n, "b");
    expect(L.children(n)[0]!.id).toBe("t1");
    expect(L.children(L.children(n)[0]!).length).toBe(1);
    L.remove(n, "solo");
    expect(L.visibleBlocks(n).map((b) => b.id)).toEqual(["a"]);
    L.split(n, "a", "column", term("c"), "c1");
    L.remove(n, "c");
    expect(L.children(L.find(n, "t1")!)[0]!.id).toBe("a");
    L.remove(n, "t1");
    expect(L.children(n)).toEqual([]);
    const root = L.container("ctx", "row", [term("x"), term("y")]);
    L.remove(root, "y");
    expect([root.id, L.children(root).length]).toEqual(["ctx", 1]);
  });

  test("removing a composition slot keeps authored containers", () => {
    const panel: Node = { ...L.container("panel", "column", [term("panel-body")]), hidden: true, size: { px: 368 } };
    const root = L.container("work-body", "row", [term("coordinator"), term("main"), structuredClone(panel)]);
    expect(L.removeSlot(root, "coordinator")).not.toBeNull();
    expect(L.find(root, "coordinator")).toBeNull();
    expect(L.find(root, "panel")).toEqual(panel);
    expect(L.removeSlot(root, "missing")).toBeNull();
  });

  test("stacks select and hidden children fall back", () => {
    const n: Node = { id: "s", type: "stack", children: [term("a"), term("b")] };
    expect(L.select(n, "s", "b")).toBe(true);
    expect(L.visibleBlocks(n).map((b) => b.id)).toEqual(["b"]);
    L.find(n, "b")!.hidden = true;
    expect(L.visibleBlocks(n).map((b) => b.id)).toEqual(["a"]);
  });

  test("swapping keeps sizes with places", () => {
    const n = L.container("r", "row", [term("a"), term("b"), term("c")]);
    L.find(n, "a")!.size = { px: 100 };
    expect(L.swap(n, "a", "c")).toBe(true);
    expect(L.children(n).map((c) => c.id)).toEqual(["c", "b", "a"]);
    expect(L.children(n)[0]!.size).toEqual({ px: 100 });
  });
});

describe("mirror.rs", () => {
  const model = () => {
    const m = new Model();
    m.addSpace("s", "work", "/work", Tab.new("t", "task", "p", "t1"));
    return m;
  };

  test("focus, zoom and settle are private", () => {
    const m = model();
    m.split("p", "row", "p2", "t2");
    const before = capture(m, null);
    expect(m.toggleZoom("p")).toBe(true);
    m.settle("t", 12);
    expect(capture(m, null)).toEqual(before);
    const view = View.capture(m);
    const other = new Model();
    replace(before, other, null);
    expect(other.tab("t")!.zoomed).toBeNull();
    view.apply(other);
    expect(other.tab("t")!.zoomed).toBe("p");
    expect(other.tab("t")!.settled).toBe(12);
  });

  test("a single pane does not restore zoom", () => {
    const m = model();
    m.split("p", "row", "p2", "t2");
    expect(m.toggleZoom("p")).toBe(true);
    const saved = View.capture(m);
    replace(capture(model(), null), m, null);
    expect(m.tab("t")!.zoomed).toBeNull();
    saved.applyMachine(m, null);
    expect(m.tab("t")!.zoomed).toBeNull();
  });

  test("a remote round trip qualifies only identity, not mod props", () => {
    const m = model();
    m.splitWith("p", "row", L.block("mod", { mod: "test", props: { terminal: "t1" } }));
    const doc = capture(m, null);
    replace(doc, m, "mac");
    expect(m.addressOf("mac/p")).toBe("mac/t1");
    expect(capture(m, "mac")).toEqual(doc);
    expect(m.space("s")).toBeDefined();
    expect(m.space("mac/s")).toBeDefined();
  });

  test("replacement preserves a valid view and falls back when deleted", () => {
    const m = model();
    m.split("p", "row", "p2", "t2");
    const doc = capture(m, null);
    m.focusPane("p");
    replace(doc, m, null);
    expect(m.focusedPane()).toBe("p");
    const other = model();
    other.removePane("p");
    replace(capture(other, null), m, null);
    expect(m.activeSpace()).toBeUndefined();
  });

  test("a late remote load restores only that machine's view", () => {
    const m = model();
    replace(capture(m, null), m, "mac");
    m.split("mac/p", "row", "mac/p2", "mac/t2");
    expect(m.toggleZoom("mac/p")).toBe(true);
    m.active = "mac/s";
    const saved = View.capture(m);
    const doc = capture(m, "mac");
    m.spaces = m.spaces.filter((s) => s.machine === null);
    m.active = "s";
    m.tab("t")!.settled = 42;
    replace(doc, m, "mac");
    saved.applyMachine(m, "mac");
    expect(m.tab("t")!.settled).toBe(42);
    expect(m.tab("mac/t")!.zoomed).toBe("mac/p");
    expect(m.active).toBe("mac/s");
  });

  test("seen attention survives a screen restart but not a new word", () => {
    const m = model();
    m.setWord("t1", "done", null, false);
    m.agents.get("t1")!.seen = false;
    const saved = View.capture(m);
    m.agents.clear();
    saved.applyMachine(m, null);
    expect(m.agents.get("t1")!.seen).toBe(false);
    m.setWord("t1", "working", null, false);
    saved.applyMachine(m, null);
    expect(m.agents.get("t1")!.seen).toBe(true);
  });

  test("unknown space and tab fields survive a read and write", () => {
    const text = {
      spaces: [{ id: "s", name: "work", folder: "/w", color: "teal", tabs: [{ id: "t", name: "", root: { id: "t", type: "row", children: [{ id: "p", type: "block", content: { terminal: "t1" } }] }, floating: [{ pane: { id: "q", type: "block", content: { terminal: "t2" } }, rect: [0.2, 0.2, 0.6, 0.6] }] }] }],
    };
    const read = readDocument(text);
    for (const machine of [null, "mac"]) {
      const m = new Model();
      replace(read, m, machine);
      const id = (s: string) => qualify(s, machine);
      m.split(id("p"), "row", id("p2"), id("t3"));
      const written = JSON.parse(JSON.stringify(capture(m, machine)));
      expect(written.spaces[0].color).toBe("teal");
      expect(written.spaces[0].tabs[0].floating).toEqual(text.spaces[0]!.tabs[0]!.floating);
    }
    const m = new Model();
    replace(read, m, null);
    expect(JSON.parse(JSON.stringify(capture(m, null)))).toEqual(text);
    expect(JSON.stringify(capture(model(), null))).not.toContain("rest");
  });

  test("shared fields can be omitted", () => {
    const doc = readDocument({ spaces: [{ id: "s", tabs: [{ id: "t" }] }] });
    expect(doc.spaces[0]!.name).toBe("");
    expect(doc.spaces[0]!.folder).toBe("");
    expect(doc.spaces[0]!.tabs[0]!.name).toBe("");
    expect(L.children(doc.spaces[0]!.tabs[0]!.root)).toEqual([]);
    expect(readDocument({})).toEqual({ spaces: [] });
  });

  test("machine blocks are deterministic and moves stay inside them", () => {
    const doc = capture(model(), null);
    const m = new Model();
    replace(doc, m, "z");
    replace(doc, m, "a");
    replace(doc, m, null);
    expect(m.spaces.map((s) => s.id)).toEqual(["s", "a/s", "z/s"]);
    m.addSpace("s2", "", "", Tab.new("t2", "", "p2", "t2"));
    m.orderSpaces();
    expect(m.moveSpace("s", Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(m.spaces.map((s) => s.id)).toEqual(["s2", "s", "a/s", "z/s"]);
    expect(m.moveSpace("z/s", 1)).toBe(true);
    expect(m.spaces.at(-1)!.id).toBe("z/s");
    replace(doc, m, "a");
    expect(m.spaces.map((s) => s.id)).toEqual(["s2", "s", "a/s", "z/s"]);
  });

  test("fresh ids are not a per-screen counter", () => {
    expect(new Model().freshId("p")).not.toBe(new Model().freshId("p"));
  });
});
