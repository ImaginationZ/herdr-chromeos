// The setup screen shown before Doriterm's UI: the machine, this
// Chromebook's public key to authorize there, and the first-use host key
// confirmation. Plain DOM with textContent only, so it
// needs nothing from the Trusted Types policy.

import type { HostKeyInfo, KeySigner } from "../src/ssh/ssh.ts";
import type { DeviceKey } from "./device-key.ts";
import { addressOf, loadConfig, type MachineConfig } from "./machine.ts";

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
  /** The device key. */
  signer: KeySigner;
  relayUrl?: string;
  relayToken?: string;
}

const RELAY_KEY = "herdr-chromeos.relay";

export class SetupScreen {
  readonly root = el("div", { className: "hc-setup" });

  constructor() {
    const style = el("style");
    style.textContent = STYLE;
    this.root.append(style);
    document.body.append(this.root);
  }

  /** Asks for the machine; shows the device key to authorize there; resolves when the owner submits. */
  ask(device: DeviceKey, error?: string, relay = false): Promise<SetupResult> {
    const saved = loadConfig() ?? { host: "127.0.0.1", port: 2223, user: "" };
    const host = el("input", { name: "host", value: saved.host, required: true, autocomplete: "off" });
    const port = el("input", { name: "port", value: String(saved.port), required: true, inputMode: "numeric" });
    const user = el("input", { name: "user", value: saved.user, required: true, autocomplete: "off" });
    const relayParam = new URLSearchParams(location.search).get("relay");
    const relayUrl = el("input", { name: "relay", value: relayParam ?? localStorage.getItem(RELAY_KEY) ?? "", required: relay, autocomplete: "off", placeholder: "wss://relay.example/ssh" });
    const relayToken = el("input", { name: "relay-token", type: "password", autocomplete: "off" });
    const submit = el("button", { type: "submit", textContent: "Connect" });
    const copy = el("button", { type: "button", className: "secondary", textContent: "Copy" });
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(device.line).then(
        () => (copy.textContent = "Copied"),
        () => (copy.textContent = "Select the line and copy it"),
      );
    });
    const form = el(
      "form",
      {},
      el("h1", { textContent: "Herdr on ChromeOS" }),
      el("p", { textContent: "The machine to open, over SSH." }),
      el("div", { className: "row" }, el("label", {}, "Host", host), el("label", {}, "Port", port), el("label", {}, "User", user)),
      el("h2", { textContent: "This Chromebook's key" }),
      el("p", {}, "Add this line to ", el("code", { textContent: "~/.ssh/authorized_keys" }), " on the machine:"),
      el("code", { className: "line", textContent: device.line, title: "This Chromebook's public key" }),
      el("div", { className: "row" }, copy),
      el("p", { textContent: `Fingerprint ${device.fingerprint}. The private key never leaves this app.` }),
      ...(relay ? [el("div", { className: "row" }, el("label", {}, "Relay", relayUrl), el("label", {}, "Relay token", relayToken))] : []),
      ...(error ? [el("p", { className: "error", textContent: error })] : []),
      el("div", { className: "row" }, submit),
    );
    this.#show(form);
    return new Promise((resolve) => {
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        resolve({
          config: { host: host.value.trim(), port: Number(port.value), user: user.value.trim() },
          signer: device,
          ...(relay ? { relayUrl: relayUrl.value.trim(), relayToken: relayToken.value } : {}),
        });
        if (relay) localStorage.setItem(RELAY_KEY, relayUrl.value.trim());
      });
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
      el("p", { textContent: "Once trusted, a different key from this address is refused until you remove it here." }),
      el("div", { className: "row" }, accept, reject),
    );
    this.#show(card);
    return new Promise((resolve) => {
      accept.addEventListener("click", () => resolve(true), { once: true });
      reject.addEventListener("click", () => resolve(false), { once: true });
    });
  }

  status(text: string): void {
    this.#show(el("div", { className: "card" }, el("p", { textContent: text })));
  }

  close(): void {
    this.root.remove();
  }

  #show(node: Node): void {
    while (this.root.childNodes.length > 1) this.root.lastChild?.remove(); // keep the <style>
    this.root.append(node);
  }
}
