// herdr-app's badge.rs for the page: the badge on the app's shelf icon,
// through the Badging API. The API takes a number or nothing, so a number
// shows as itself, other text as a dot, and null or blank clears it, as in
// badge.rs. The last call wins. Where the page has no Badging API (tests, a
// browser tab), it does nothing, as herdr-app does off macOS.

type Badging = { setAppBadge?(n?: number): Promise<void>; clearAppBadge?(): Promise<void> };

let shown: string | null = null;

export function setBadge(text: string | null): void {
  const t = typeof text === "string" && text.trim() !== "" ? text.trim() : null;
  if (t === shown) return;
  shown = t;
  const nav = (globalThis as { navigator?: Badging }).navigator;
  if (!nav?.setAppBadge || !nav.clearAppBadge) return;
  const done = t === null ? nav.clearAppBadge() : /^\d+$/.test(t) ? nav.setAppBadge(Number(t)) : nav.setAppBadge();
  done.catch((e) => console.warn(`setBadge: ${e}`));
}
