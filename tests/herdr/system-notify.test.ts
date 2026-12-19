// System notifications (herdr-app b0e6d7d, backported: docs/herdr-parity.md,
// *System notifications*): Settings' System delivery turns toasts into system
// notifications whose click runs the toast's action; Settings' test button;
// mods' tagged notifications, and clicks held for a mod until it listens.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { AppHome, memoryKeyValue } from "../../src/herdr/apphome.ts";
import { systemNotify, withdrawSystemNotification } from "../../src/herdr/herdr.ts";
import * as SN from "../../src/herdr/system-notify.ts";
import { AppWindow } from "../../src/herdr/window.ts";

let shown: [SN.SystemNotification, () => void][] = [];
let dismissed: string[] = [];
let before: SN.Sink;
beforeEach(() => {
  shown = [];
  dismissed = [];
  before = SN.setSink({ show: (n, clicked) => void shown.push([n, clicked]), dismiss: (tag) => void dismissed.push(tag) });
});
afterEach(() => SN.setSink(before));

function window(): { w: AppWindow; overlays: string[]; ran: [string, unknown][] } {
  const overlays: string[] = [];
  const w = new AppWindow({ core: {} as never, home: new AppHome(memoryKeyValue()), hooks: { openOverlay: (id) => void overlays.push(id) } });
  const ran: [string, unknown][] = [];
  w.run = (async (name: string, args: unknown) => (ran.push([name, args]), null)) as never;
  return { w, overlays, ran };
}

const toast = { kind: "toast", notification: { title: "Saved", body: "", action: { name: "app.settings", args: { section: "alerts" } } } };

test("in-app, the default: a toast is drawn in the window", () => {
  const { w, overlays } = window();
  w.openOverlay("in-app", toast);
  expect(overlays).toEqual(["in-app"]);
  expect(shown).toEqual([]);
});

test("System: a toast is a system notification instead; a click runs its action once", () => {
  const { w, overlays, ran } = window();
  w.person.notifications = "system";
  w.openOverlay("o1", toast);
  expect(overlays).toEqual([]);
  expect(w.overlays.some((o) => o.id === "o1")).toBe(false);
  expect(shown).toHaveLength(1);
  const [n, click] = shown[0]!;
  expect(n.title).toBe("Saved");
  expect(n.tag).toMatch(/^herdr-app\/[0-9a-f]+\/o1$/);
  click();
  click();
  expect(ran).toEqual([["app.settings", { section: "alerts" }]]);
});

test("System: closing the toast's id takes the notification down", () => {
  const { w } = window();
  w.person.notifications = "system";
  w.openOverlay("o2", toast);
  w.closeOverlay("o2");
  expect(dismissed).toEqual([shown[0]![0].tag]);
});

test("System: at most 256 can still run an action; the oldest is taken down", () => {
  const { w } = window();
  w.person.notifications = "system";
  for (let i = 0; i < 257; i++) w.openOverlay(`n${i}`, toast);
  expect(dismissed).toEqual([shown[0]![0].tag]);
});

test("app.test_notification posts herdr-app's test notification", async () => {
  const w = new AppWindow({ core: {} as never, home: new AppHome(memoryKeyValue()) });
  expect(AppWindow.check("app.test_notification", null)).toBeNull();
  await w.run("app.test_notification", null);
  expect(shown.map(([n]) => n)).toEqual([SN.TEST_NOTIFICATION]);
});

test("a mod's notifications are tagged by the mod; withdraw takes one down; a tag and title are needed", () => {
  systemNotify({ tag: "t1", title: "Claude needs you", body: "approve Bash: make" });
  withdrawSystemNotification("t1");
  expect(shown.map(([n]) => n)).toEqual([{ tag: SN.systemTag("", "t1"), title: "Claude needs you", body: "approve Bash: make" }]);
  expect(dismissed).toEqual([SN.systemTag("", "t1")]);
  expect(() => systemNotify({ tag: "", title: "x" })).toThrow("systemNotify needs { tag, title }");
});

test("a click reaches the mod that posted it, held until it listens, never another mod", () => {
  SN.clicked(SN.systemTag("notes", "t0"));
  SN.clicked(SN.systemTag("other", "x"));
  SN.clicked("herdr-test");
  const got: string[] = [];
  const stop = SN.listen("notes", (tag) => got.push(tag));
  expect(got).toEqual(["t0"]);
  SN.clicked(SN.systemTag("notes", "t1"));
  stop();
  SN.clicked(SN.systemTag("notes", "t2"));
  expect(got).toEqual(["t0", "t1"]);
});
