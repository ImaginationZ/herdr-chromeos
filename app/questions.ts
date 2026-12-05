// What the app's SSH asks in the page, where ssh would ask in a terminal
// (docs/herdr-parity.md, deviation 5): a first-use host key to trust, and,
// when a machine refuses the device key where ssh would ask for a password,
// the key's authorized_keys line with Try again. herdr-app has neither: its
// Add machine sends the person to a terminal for both. Also, for a build
// without Direct Sockets only, the relay to reach machines through
// (DESIGN.md, *Carriers*), which herdr-app has no counterpart for.
//
// Each question is a dialog over the window, in the theme's colors; the
// newest shows, and a question asked twice (two dials of one machine) is
// asked once. Plain DOM with textContent only, so it needs nothing from the
// Trusted Types policy.

import type { HostKeyInfo } from "../src/ssh/ssh.ts";
import type { DeviceKey } from "./device-key.ts";
import { addressOf, type MachineConfig } from "./machine.ts";

export const RELAY_KEY = "herdr-chromeos.relay";

type Theme = Record<string, string | undefined>;

/** The host key file sshd keeps for a key type: ed25519, ecdsa or rsa. */
function keyFile(type: string): string {
  if (type.includes("ed25519")) return "ed25519";
  if (type.startsWith("ecdsa")) return "ecdsa";
  return "rsa";
}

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
.hq-card code.line{display:block;padding:8px;user-select:all}
.hq-card .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.hq-card label{display:grid;gap:4px;flex:1 1 160px;color:var(--hq-muted)}
.hq-card input{font:13px "JetBrains Mono",ui-monospace,monospace;background:var(--hq-bg);color:var(--hq-fg);border:1px solid var(--hq-border);border-radius:8px;padding:7px 9px}
.hq-card button{font:inherit;font-weight:500;padding:6px 14px;border-radius:8px;border:1px solid var(--hq-border);background:var(--hq-raised);color:var(--hq-fg);cursor:pointer}
.hq-card button.primary{background:var(--hq-solid);color:var(--hq-solid-fg);border-color:transparent}
.hq-card .error{color:var(--hq-blocked);white-space:pre-wrap}
`;

/** Answers to the questions the app's SSH asks; DeviceKey's line is the one to authorize. */
export class Questions {
  readonly root = el("div", { className: "hq-layer" });
  readonly #layers: HTMLElement[] = [];
  readonly #asking = new Map<string, Promise<unknown>>();
  /** The theme's colors, once the window runs (src/herdr: theme()). */
  theme: () => Theme = () => ({});

  constructor(readonly device: DeviceKey) {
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

  #once<T>(key: string, ask: () => Promise<T>): Promise<T> {
    let p = this.#asking.get(key) as Promise<T> | undefined;
    if (!p) {
      p = ask().finally(() => this.#asking.delete(key));
      this.#asking.set(key, p);
    }
    return p;
  }

  /** The first-use question: compare the fingerprint with one from a trusted source. Resolves true to trust it. */
  hostKey(config: MachineConfig, info: HostKeyInfo): Promise<boolean> {
    return this.#once(`host ${addressOf(config)} ${info.fingerprint}`, () => {
      const accept = el("button", { type: "button", className: "primary", textContent: "Trust this key" });
      const reject = el("button", { type: "button", textContent: "Cancel" });
      const card = this.#card(
        "dialog",
        `First connection to ${addressOf(config)}`,
        el("p", { textContent: "Compare this fingerprint with the one the machine itself prints:" }),
        el("code", { textContent: `${info.type} ${info.fingerprint}` }),
        el("p", {}, "On the machine: ", el("code", { textContent: `ssh-keygen -lf /etc/ssh/ssh_host_${keyFile(info.type)}_key.pub` })),
        el("p", { textContent: "Once trusted, the key is kept in the app's ~/.ssh/known_hosts, and a different key from this address is refused." }),
        el("div", { className: "row" }, accept, reject),
      );
      return this.#answer(card, [accept, true], [reject, false]);
    });
  }

  /**
   * A machine refused the device key (deviation 5): its authorized_keys
   * line, and Try again. Resolves true to try again, false on Cancel.
   */
  refused(name: string, config: MachineConfig | undefined, error?: string): Promise<boolean> {
    return this.#once(`refused ${name}`, () => {
      const retry = el("button", { type: "button", className: "primary", textContent: "Try again" });
      const cancel = el("button", { type: "button", textContent: "Cancel" });
      const where = config ? `${config.user}@${addressOf(config)}` : name;
      const card = this.#card(
        "alertdialog",
        `${name} did not accept this app's key`,
        el("p", {}, "Add this line to ", el("code", { textContent: "~/.ssh/authorized_keys" }), ` for ${where}, then try again:`),
        el("code", { className: "line", textContent: this.device.line, title: "This app's public key" }),
        el("div", { className: "row" }, this.#copy()),
        el("p", { textContent: `Fingerprint ${this.device.fingerprint}. The private key never leaves this app.` }),
        ...(error ? [el("p", { className: "error", textContent: error })] : []),
        el("div", { className: "row" }, retry, cancel),
      );
      return this.#answer(card, [retry, true], [cancel, false]);
    });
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

  #copy(): HTMLButtonElement {
    const copy = el("button", { type: "button", textContent: "Copy" });
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(this.device.line).then(
        () => (copy.textContent = "Copied"),
        () => (copy.textContent = "Select the line and copy it"),
      );
    });
    return copy;
  }

  #card(role: string, title: string, ...children: Node[]): HTMLElement {
    const card = el("div", { className: "hq-card" }, el("h1", { textContent: title }), ...children);
    card.setAttribute("role", role);
    card.setAttribute("aria-label", title);
    return card;
  }

  #answer<T>(card: HTMLElement, ...choices: [HTMLButtonElement, T][]): Promise<T> {
    this.#push(card);
    choices[0]![0].focus();
    return new Promise((resolve) => {
      for (const [button, value] of choices) {
        button.addEventListener(
          "click",
          () => {
            this.#pop(card);
            resolve(value);
          },
          { once: true },
        );
      }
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
