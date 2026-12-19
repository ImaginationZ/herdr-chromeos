import { expect, test } from "bun:test";
import { setBadge } from "../../src/herdr/badge.ts";

test("setBadge: a number as itself, other text as a dot, blank clears, the same text once", () => {
  const calls: string[] = [];
  const nav = globalThis.navigator as unknown as Record<string, unknown>;
  const saved = [nav.setAppBadge, nav.clearAppBadge];
  nav.setAppBadge = (n?: number) => (calls.push(n === undefined ? "dot" : `n=${n}`), Promise.resolve());
  nav.clearAppBadge = () => (calls.push("clear"), Promise.resolve());
  try {
    setBadge("3");
    setBadge(" 3 ");
    setBadge("!");
    setBadge("  ");
    setBadge(null);
    setBadge("12");
    expect(calls).toEqual(["n=3", "dot", "clear", "n=12"]);
  } finally {
    [nav.setAppBadge, nav.clearAppBadge] = saved;
  }
});
