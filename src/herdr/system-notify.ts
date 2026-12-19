// System notifications for the page, as gpui's show_system_notification and
// dismiss_system_notification are for herdr-app after b0e6d7d (#634, a
// backport past the pin, docs/herdr-parity.md): the browser's Notification
// API, which ChromeOS shows in its notification area. A newer notification
// with the same tag replaces the older one. A click brings the window forward,
// closes the notification and calls its `clicked`. Where the page has no
// Notification API (tests, some browsers), nothing shows; tests set a sink.

export interface SystemNotification {
  tag: string;
  title: string;
  body: string;
}

export interface Sink {
  show(n: SystemNotification, clicked: () => void): void;
  dismiss(tag: string): void;
}

type Shown = { close(): void; onclick: ((e: Event) => void) | null };
type NotificationCtor = {
  new (title: string, options: { body?: string; tag?: string; icon?: string }): Shown;
  permission: "default" | "granted" | "denied";
  requestPermission(): Promise<"default" | "granted" | "denied">;
};

/** The browser's notifications, asking for permission the first time one is posted. */
export function browserSink(): Sink {
  const shown = new Map<string, Shown>();
  const api = (): NotificationCtor | null => (globalThis as { Notification?: NotificationCtor }).Notification ?? null;
  const post = (N: NotificationCtor, n: SystemNotification, clicked: () => void) => {
    shown.get(n.tag)?.close();
    const note = new N(n.title, { body: n.body, tag: n.tag, icon: "/icons/herdr.png" });
    note.onclick = (e) => {
      e.preventDefault();
      globalThis.focus?.();
      note.close();
      if (shown.get(n.tag) === note) shown.delete(n.tag);
      clicked();
    };
    shown.set(n.tag, note);
  };
  return {
    show(n, clicked) {
      const N = api();
      if (!N) return;
      if (N.permission === "granted") return post(N, n, clicked);
      if (N.permission === "denied") return console.warn(`herdr-chromeos: notifications are blocked for this app, so "${n.title}" was not shown`);
      void N.requestPermission().then((p) => {
        if (p === "granted") post(N, n, clicked);
        else console.warn(`herdr-chromeos: notifications were not allowed, so "${n.title}" was not shown`);
      });
    },
    dismiss(tag) {
      shown.get(tag)?.close();
      shown.delete(tag);
    },
  };
}

let sink: Sink = browserSink();

/** Where notifications go from now on (tests); returns the one before. */
export function setSink(s: Sink): Sink {
  const before = sink;
  sink = s;
  return before;
}

export const show = (n: SystemNotification, clicked: () => void = () => {}): void => sink.show(n, clicked);
export const dismiss = (tag: string): void => sink.dismiss(tag);

/** alert.rs `test_notification`: what Settings > Alerts sends on request. */
export const TEST_NOTIFICATION: SystemNotification = {
  tag: "herdr-test",
  title: "Herdr can reach you here",
  body: "System notifications from Herdr look like this.",
};

// alert.rs: the notifications mods post (`systemNotify`), each tagged with the
// posting mod's name, so a click goes back to that mod; a click for a mod with
// no listener yet is held until one listens.

const PREFIX = "herdr-mod/";
const listeners: [string, (tag: string) => void][] = [];
const held: [string, string][] = [];

/** alert.rs `system_tag`: a mod's own tag, scoped to the mod. */
export const systemTag = (mod: string, tag: string): string => `${PREFIX}${mod}/${tag}`;

/** alert.rs `clicked`: a click on a mod's notification goes to that mod's listeners, else waits for one. */
export function clicked(systemTag: string): void {
  if (!systemTag.startsWith(PREFIX)) return;
  const rest = systemTag.slice(PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return;
  const [mod, tag] = [rest.slice(0, slash), rest.slice(slash + 1)];
  const to = listeners.filter(([name]) => name === mod);
  if (to.length === 0) held.push([mod, tag]);
  for (const [, deliver] of to) deliver(tag);
}

/** alert.rs `listen`: clicks on `mod`'s notifications for one listening copy; held ones come now. */
export function listen(mod: string, deliver: (tag: string) => void): () => void {
  for (let i = 0; i < held.length; ) {
    if (held[i]![0] === mod) deliver(held.splice(i, 1)[0]![1]);
    else i++;
  }
  const entry: [string, (tag: string) => void] = [mod, deliver];
  listeners.push(entry);
  return () => {
    const i = listeners.indexOf(entry);
    if (i >= 0) listeners.splice(i, 1);
  };
}
