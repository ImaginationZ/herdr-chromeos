// The setup screen, over Doriterm's UI: the first machine (or another one,
// from Add machine), this Chromebook's public key to authorize there, the
// first-use host key confirmation, and a machine that refused the key.
// Each question is a layer; the screen shows the newest and goes once none is
// left, so a host key question during an add returns to the add. Plain DOM
// with textContent only, so it needs nothing from the Trusted Types policy.

import type { HostKeyInfo } from "../src/ssh/ssh.ts";
import type { DeviceKey } from "./device-key.ts";
import { addressOf, type MachineConfig } from "./machine.ts";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

const STYLE = `
.hc-setup{position:fixed;inset:0;display:grid;place-items:center;background:#0f1115;color:#e6e6e6;font:15px/1.45 system-ui,sans-serif;z-index:2147483647;overflow:auto;padding:16px}
.hc-setup form,.hc-setup .card{width:min(520px,100%);display:grid;gap:12px;background:#171a21;border:1px solid #2a2f3a;border-radius:10px;padding:20px}
.hc-setup h1{font-size:18px;margin:0}
.hc-setup p{margin:0;color:#aab}
.hc-setup label{display:grid;gap:4px;font-size:13px;color:#ccd}
.hc-setup input,.hc-setup textarea{font:13px ui-monospace,monospace;background:#0f1115;color:#e6e6e6;border:1px solid #2a2f3a;border-radius:6px;padding:8px}
.hc-setup textarea{min-height:120px}
.hc-setup .row{display:flex;gap:8px;flex-wrap:wrap}
.hc-add{position:fixed;bottom:5px;right:200px;z-index:2147483646;font:12px/1.2 system-ui,sans-serif;padding:3px 10px;border-radius:5px;border:1px solid #3b4252;background:#171a21;color:#aab;cursor:pointer;opacity:.8}
.hc-add:hover{opacity:1;color:#e6e6e6}
@media (max-width:720px){.hc-add{display:none}}
.hc-setup .row label{flex:1 1 120px}
.hc-setup button{font:inherit;padding:8px 14px;border-radius:6px;border:1px solid #3b4252;background:#2b5d8c;color:#fff;cursor:pointer}
.hc-setup button.secondary{background:transparent;color:#ccd}
.hc-setup .error{color:#ff8a80;white-space:pre-wrap}
.hc-setup h2{font-size:14px;margin:4px 0 0}
.hc-setup code.line{display:block;user-select:all}
.hc-setup code{font:13px ui-monospace,monospace;background:#0f1115;padding:2px 4px;border-radius:4px;word-break:break-all}
`;

/** The host key file sshd keeps for a key type: ed25519, ecdsa or rsa. */
function keyFile(type: string): string {
  if (type.includes("ed25519")) return "ed25519";
  if (type.startsWith("ecdsa")) return "ecdsa";
  return "rsa";
}

export interface SetupResult {
  config: MachineConfig;
  relayUrl?: string;
  relayToken?: string;
}

export interface AskOptions {
  /** Why the last try failed. */
  error?: string;
  /** Ask for a relay too (a build without Direct Sockets). */
  relay?: boolean;
  /** The values to start from. */
  saved?: MachineConfig;
  /** Add machine (not the first run): a title of its own and a Cancel. */
  another?: boolean;
}

export const RELAY_KEY = "herdr-chromeos.relay";

interface Layer {
  node: Node;
}

function copyButton(device: DeviceKey): HTMLButtonElement {
  const copy = el("button", { type: "button", className: "secondary", textContent: "Copy" });
  copy.addEventListener("click", () => {
    navigator.clipboard.writeText(device.line).then(
      () => (copy.textContent = "Copied"),
      () => (copy.textContent = "Select the line and copy it"),
    );
  });
  return copy;
}

function keyLine(device: DeviceKey): HTMLElement {
  return el("code", { className: "line", textContent: device.line, title: "This Chromebook's public key" });
}

export class SetupScreen {
  readonly root = el("div", { className: "hc-setup" });
  readonly #layers: Layer[] = [];

  constructor() {
    const style = el("style");
    style.textContent = STYLE;
    document.head.append(style);
  }

  /** Whether a question is showing. */
  get open(): boolean {
    return this.#layers.length > 0;
  }

  /** Asks for a machine; shows the device key to authorize there; resolves when the owner submits, or null on Cancel. */
  ask(device: DeviceKey, opts: AskOptions = {}): Promise<SetupResult | null> {
    const saved = opts.saved ?? { host: opts.another ? "" : "127.0.0.1", port: opts.another ? 22 : 2223, user: "" };
    const relay = opts.relay === true;
    const host = el("input", { name: "host", value: saved.host, required: true, autocomplete: "off" });
    const port = el("input", { name: "port", value: String(saved.port), required: true, inputMode: "numeric" });
    const user = el("input", { name: "user", value: saved.user, required: true, autocomplete: "off" });
    const relayParam = new URLSearchParams(location.search).get("relay");
    const relayUrl = el("input", { name: "relay", value: relayParam ?? localStorage.getItem(RELAY_KEY) ?? "", required: relay, autocomplete: "off", placeholder: "wss://relay.example/ssh" });
    const relayToken = el("input", { name: "relay-token", type: "password", autocomplete: "off" });
    const submit = el("button", { type: "submit", textContent: opts.another ? "Add" : "Connect" });
    const cancel = el("button", { type: "button", className: "secondary", textContent: "Cancel" });
    const form = el(
      "form",
      { ariaLabel: opts.another ? "Add machine" : "Herdr on ChromeOS" },
      el("h1", { textContent: opts.another ? "Add machine" : "Herdr on ChromeOS" }),
      el("p", { textContent: opts.another ? "Another machine to open, over SSH, with this Chromebook's key." : "The machine to open, over SSH." }),
      el("div", { className: "row" }, el("label", {}, "Host", host), el("label", {}, "Port", port), el("label", {}, "User", user)),
      el("h2", { textContent: "This Chromebook's key" }),
      el("p", {}, "Add this line to ", el("code", { textContent: "~/.ssh/authorized_keys" }), " on the machine:"),
      keyLine(device),
      el("div", { className: "row" }, copyButton(device)),
      el("p", { textContent: `Fingerprint ${device.fingerprint}. The private key never leaves this app.` }),
      ...(relay ? [el("div", { className: "row" }, el("label", {}, "Relay", relayUrl), el("label", {}, "Relay token", relayToken))] : []),
      ...(opts.error ? [el("p", { className: "error", textContent: opts.error })] : []),
      el("div", { className: "row" }, submit, ...(opts.another ? [cancel] : [])),
    );
    const layer = this.#push(form);
    return new Promise((resolve) => {
      cancel.addEventListener("click", () => {
        this.#pop(layer);
        resolve(null);
      });
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        this.#pop(layer);
        if (relay) localStorage.setItem(RELAY_KEY, relayUrl.value.trim());
        resolve({
          config: { host: host.value.trim(), port: Number(port.value), user: user.value.trim() },
          ...(relay ? { relayUrl: relayUrl.value.trim(), relayToken: relayToken.value } : {}),
        });
      });
      host.focus();
    });
  }

  /** The first-use question: compare the fingerprint with one from a trusted source. */
  confirmHostKey(config: MachineConfig, info: HostKeyInfo): Promise<boolean> {
    const accept = el("button", { type: "button", textContent: "Trust this key" });
    const reject = el("button", { type: "button", className: "secondary", textContent: "Cancel" });
    const card = el(
      "div",
      { className: "card", role: "dialog" },
      el("h1", { textContent: `First connection to ${addressOf(config)}` }),
      el("p", { textContent: "Compare this fingerprint with the one the machine itself prints:" }),
      el("code", { textContent: `${info.type} ${info.fingerprint}` }),
      el("p", {}, "On the machine: ", el("code", { textContent: `ssh-keygen -lf /etc/ssh/ssh_host_${keyFile(info.type)}_key.pub` })),
      el("p", { textContent: "Once trusted, the key is kept in the app's ~/.ssh/known_hosts, and a different key from this address is refused." }),
      el("div", { className: "row" }, accept, reject),
    );
    const layer = this.#push(card);
    return new Promise((resolve) => {
      const answer = (ok: boolean) => {
        this.#pop(layer);
        resolve(ok);
      };
      accept.addEventListener("click", () => answer(true), { once: true });
      reject.addEventListener("click", () => answer(false), { once: true });
    });
  }

  /**
   * A machine refused the device key (docs/herdr-parity.md, deviation 3):
   * its authorized_keys line, and Try again. Resolves "retry", or "later"
   * to go on with the other machines.
   */
  refused(device: DeviceKey, name: string, config: MachineConfig | undefined, error?: string): Promise<"retry" | "later"> {
    const retry = el("button", { type: "button", textContent: "Try again" });
    const later = el("button", { type: "button", className: "secondary", textContent: "Not now" });
    const where = config ? `${config.user}@${addressOf(config)}` : name;
    const card = el(
      "div",
      { className: "card", role: "alertdialog", ariaLabel: `${name} did not accept this Chromebook's key` },
      el("h1", { textContent: `${name} did not accept this Chromebook's key` }),
      el("p", {}, "Add this line to ", el("code", { textContent: "~/.ssh/authorized_keys" }), ` for ${where}, then try again:`),
      keyLine(device),
      el("div", { className: "row" }, copyButton(device)),
      ...(error ? [el("p", { className: "error", textContent: error })] : []),
      el("div", { className: "row" }, retry, later),
    );
    const layer = this.#push(card);
    return new Promise((resolve) => {
      const answer = (a: "retry" | "later") => {
        this.#pop(layer);
        resolve(a);
      };
      retry.addEventListener("click", () => answer("retry"), { once: true });
      later.addEventListener("click", () => answer("later"), { once: true });
    });
  }

  /** A line of progress; `done` takes it away. */
  status(text: string): { done(): void } {
    const layer = this.#push(el("div", { className: "card", role: "status" }, el("p", { textContent: text })));
    return { done: () => this.#pop(layer) };
  }

  #push(node: Node): Layer {
    const layer = { node };
    this.#layers.push(layer);
    this.#render();
    return layer;
  }

  #pop(layer: Layer): void {
    const i = this.#layers.indexOf(layer);
    if (i >= 0) this.#layers.splice(i, 1);
    this.#render();
  }

  #render(): void {
    const top = this.#layers.at(-1);
    if (!top) {
      this.root.remove();
      return;
    }
    if (this.root.lastChild !== top.node) this.root.replaceChildren(top.node);
    if (!this.root.isConnected) document.body.append(this.root);
  }
}
