// What the app asks in the page: for a build without Direct Sockets only,
// the relay to reach machines through (DESIGN.md, *Carriers*), which
// herdr-app has no counterpart for. A host key to trust, a password or a code
// and a refused device key are asked where ssh asks them, in a terminal: This
// computer's shell (go/shell) for `hc machine add` and `hc machine login`, as
// herdr-app's mods say to run them.
//
// One more, for the folders picked in ChromeOS (app/folders.ts): Chrome opens
// its picker or asks for a folder's permission only right after a key or a
// click; where a command reaches it later, a button here is that click.
//
// The question is a dialog over the window, in the theme's colors. Plain DOM
// with textContent only, so it needs nothing from the Trusted Types policy.

export const RELAY_KEY = "herdr-chromeos.relay";

type Theme = Record<string, string | undefined>;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

const STYLE = `
.hq-layer{position:fixed;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.35);z-index:2147483646;padding:16px;font:13px/1.5 Geist,system-ui,sans-serif}
.hq-card{width:min(520px,100%);display:grid;gap:10px;background:var(--hq-popover);color:var(--hq-fg);border:1px solid var(--hq-border);border-radius:12px;padding:18px;box-shadow:0 12px 40px rgba(0,0,0,.35)}
.hq-card h1{font-size:15px;font-weight:600;margin:0}
.hq-card p{margin:0;color:var(--hq-muted)}
.hq-card code{font:12px "JetBrains Mono",ui-monospace,monospace;background:var(--hq-bg);border:1px solid var(--hq-border);padding:2px 5px;border-radius:6px;word-break:break-all;color:var(--hq-fg)}
.hq-card .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.hq-card label{display:grid;gap:4px;flex:1 1 160px;color:var(--hq-muted)}
.hq-card input{font:13px "JetBrains Mono",ui-monospace,monospace;background:var(--hq-bg);color:var(--hq-fg);border:1px solid var(--hq-border);border-radius:8px;padding:7px 9px}
.hq-card button{font:inherit;font-weight:500;padding:6px 14px;border-radius:8px;border:1px solid var(--hq-border);background:var(--hq-raised);color:var(--hq-fg);cursor:pointer}
.hq-card button.primary{background:var(--hq-solid);color:var(--hq-solid-fg);border-color:transparent}
.hq-card .error{color:var(--hq-blocked);white-space:pre-wrap}
`;

/** The page's one question: the relay, where the build has no Direct Sockets. */
export class Questions {
  readonly root = el("div", { className: "hq-layer" });
  readonly #layers: HTMLElement[] = [];
  /** The theme's colors, once the window runs (src/herdr: theme()). */
  theme: () => Theme = () => ({});

  constructor() {
    const style = el("style");
    style.textContent = STYLE;
    document.head.append(style);
    // Keys typed here are the question's, not the window's bindings (registered before the window's own listener).
    addEventListener(
      "keydown",
      (e) => {
        if (this.open && e.target instanceof Node && this.root.contains(e.target)) e.stopImmediatePropagation();
      },
      true,
    );
  }

  /** Whether a question is showing (tests, the window's keys). */
  get open(): boolean {
    return this.#layers.length > 0;
  }

  /** A build without Direct Sockets: the relay to reach machines through. Resolves its URL and token. */
  relay(saved: string | undefined, error?: string): Promise<{ relayUrl: string; relayToken: string }> {
    const url = el("input", { name: "relay", value: saved ?? "", required: true, autocomplete: "off", placeholder: "wss://relay.example/ssh" });
    const token = el("input", { name: "relay-token", type: "password", autocomplete: "off" });
    const go = el("button", { type: "submit", className: "primary", textContent: "Connect" });
    const form = el(
      "form",
      { className: "hq-card", ariaLabel: "Relay" },
      el("h1", { textContent: "Relay" }),
      el("p", { textContent: "This browser has no Direct Sockets: the app reaches machines over SSH through a relay that carries only SSH's encrypted bytes." }),
      el("div", { className: "row" }, el("label", {}, "Relay", url), el("label", {}, "Relay token", token)),
      ...(error ? [el("p", { className: "error", textContent: error })] : []),
      el("div", { className: "row" }, go),
    );
    this.#push(form);
    url.focus();
    return new Promise((resolve) => {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        this.#pop(form);
        localStorage.setItem(RELAY_KEY, url.value.trim());
        resolve({ relayUrl: url.value.trim(), relayToken: token.value });
      });
    });
  }

  /**
   * Runs `act` (a picker, a permission prompt) at once while the page has a
   * user activation; otherwise from a button the person presses, which
   * gives it one. Resolves undefined when the person declines.
   */
  activate<T>(why: { title: string; text: string; action: string }, act: () => Promise<T>): Promise<T | undefined> {
    const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
    if (!activation || activation.isActive) return act();
    const go = el("button", { type: "button", className: "primary", textContent: why.action });
    const no = el("button", { type: "button", textContent: "Cancel" });
    const card = el(
      "div",
      { className: "hq-card", ariaLabel: why.title },
      el("h1", { textContent: why.title }),
      el("p", { textContent: why.text }),
      el("div", { className: "row" }, go, no),
    );
    card.dataset.question = "activate";
    this.#push(card);
    go.focus();
    return new Promise((resolve, reject) => {
      go.addEventListener("click", () => {
        this.#pop(card);
        // In the click itself, so Chrome sees the person's gesture.
        act().then(resolve, reject);
      });
      no.addEventListener("click", () => {
        this.#pop(card);
        resolve(undefined);
      });
    });
  }

  #push(node: HTMLElement): void {
    this.#layers.push(node);
    this.#render();
  }

  #pop(node: HTMLElement): void {
    const i = this.#layers.indexOf(node);
    if (i >= 0) this.#layers.splice(i, 1);
    this.#render();
  }

  #render(): void {
    const top = this.#layers.at(-1);
    if (!top) {
      this.root.remove();
      return;
    }
    const t = this.theme();
    const s = this.root.style;
    const set = (name: string, value: string | undefined, fallback: string) => s.setProperty(name, value ?? fallback);
    set("--hq-popover", t.popover, "#1d1f23");
    set("--hq-fg", t.foreground, "#e6e6e6");
    set("--hq-muted", t.muted, "#a0a4ad");
    set("--hq-border", t.border, "#33363d");
    set("--hq-bg", t.background, "#16181b");
    set("--hq-raised", t.raised, "#26292f");
    set("--hq-solid", t.solid, "#e6e6e6");
    set("--hq-solid-fg", t.solid_foreground, "#16181b");
    set("--hq-blocked", t.blocked, "#ff8a80");
    if (this.root.lastChild !== top) this.root.replaceChildren(top);
    if (!this.root.isConnected) document.body.append(this.root);
  }
}
