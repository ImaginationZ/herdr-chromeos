// The herdr module's end-to-end page: one screen of the app over the in-app
// core. A WebSocket to the test server carries the core's bytes (the test
// server hands its other end to core.serve), Doriterm's HcConnection speaks
// over it, src/herdr/herdr.ts runs the window, and src/workspace draws it:
// the main layout (layouts/main.json) with herdr-app's own mods, from the
// patched copy of its defaults, and Doriterm's terminal in each pane.
// window.__e2e gives the test the module, the window, the overlays opened
// and the copies.

import { config, missing } from "../../../src/kit/element.js";
import * as herdr from "herdr";
import { Workspace } from "../../../src/workspace/frame.ts";
import { HcConnection } from "../../../upstream/doriterm/packages/client/src/connection.ts";

const HOME = "/dist/herdr-app/defaults/";
config.assets = HOME;
import { FRAMES, MODS } from "../../../app/mods.ts";
import { AppHome, homeReader, memoryHomeStore } from "../../../app/home.ts";
import { networkIn } from "../../../app/network.ts";
import { fakeNetwork } from "./fake-network.js";

// ---- the core over a WebSocket -------------------------------------------------
function socketLink(url) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const data = new Set();
  const ends = new Set();
  let ended = false;
  const end = (error) => {
    if (ended) return;
    ended = true;
    for (const l of ends) l(error);
  };
  ws.addEventListener("message", (e) => {
    const bytes = new Uint8Array(e.data);
    for (const l of data) l(bytes);
  });
  ws.addEventListener("close", (e) => end(e.code === 1000 ? undefined : new Error(`socket closed (${e.code})`)));
  const link = {
    send: (b) => ws.send(b),
    onData: (l) => (data.add(l), () => data.delete(l)),
    onClose: (l) => (ends.add(l), () => ends.delete(l)),
    close: () => ws.close(1000),
  };
  return new Promise((ok, fail) => {
    ws.addEventListener("open", () => ok(link), { once: true });
    ws.addEventListener("error", () => fail(new Error("socket failed")), { once: true });
  });
}

// The mods load before the window draws, as herdr-app finds them in mods/ at start.
const modJson = {};
const views = {};
await Promise.all([...MODS.map(async (m) => {
  const r = await fetch(`${HOME}mods/${m}/mod.json`);
  if (!r.ok) return;
  modJson[m] = await r.json();
  views[m] = (await import(`${HOME}mods/${m}/main.js`)).default;
}), ...FRAMES.map(async (f) => {
  const r = await fetch(`${HOME}frame/${f}/mod.json`);
  if (!r.ok) return;
  modJson[`frame-${f}`] = await r.json();
  views[`frame-${f}`] = (await import(`${HOME}frame/${f}/main.js`)).default;
})]);
const keysText = await (await fetch(`${HOME}keys.json`)).text();

const opened = [];
let ws = null;
const connection = await HcConnection.open(await socketLink(`ws://${location.host}/core`));
// The app's own home, in memory: ~/.ssh/config, which Settings edits, and a device key's line.
const homeStore = memoryHomeStore({ "/home/herdr-chromeos/.ssh/config": "Host box\n  HostName box.example\n" });
const appHome = new AppHome(homeStore, { line: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE2eTestKeyOnly herdr-chromeos", fingerprint: "SHA256:test" });
// ?network=1: Settings > Network over app/network.ts, with stand-ins for herdrSsh's components (fake-network.js).
const net = new URLSearchParams(location.search).has("network") ? fakeNetwork() : null;
const network = net ? networkIn({ home: appHome, modules: net.modules, pickFile: net.pickFile, open: net.open, now: net.now }) : null;
const networkCounted = network && { ...network, status: () => (net.polls++, network.status()) };
const app = herdr.startHerdr({
  connection,
  tickMs: 100,
  home: homeReader(appHome),
  homeWriter: appHome,
  ...(networkCounted ? { network: networkCounted } : {}),
  mods: MODS,
  terminalRows: (t, from, count) => ws?.terminals.get(t)?.rows(from, count) ?? null,
  hooks: {
    modJson: (name) => modJson[name] ?? null,
    openOverlay: (id, spec) => {
      opened.push([id, structuredClone(spec)]);
      ws?.openOverlay(id, spec);
    },
    closeOverlay: (id) => ws?.closeOverlay(id),
    changed: () => ws?.schedule(),
    drawn: (name, args) => ws.drawn(name, args),
    modCommand: (m, c) => ws?.modCommand(m, c) ?? false,
  },
});
await app.idle();

const root = document.createElement("div");
root.id = "herdr";
document.body.append(root);
ws = new Workspace({
  root,
  app,
  herdr,
  connection,
  views,
  modJson: (name) => modJson[name] ?? null,
  keysText: () => app.home.read("keys.json") ?? keysText,
});
ws.render();

window.__e2e = {
  herdr, app, ws, opened, homeStore, net,
  copies: () => [...ws.copies.entries()].map(([slot, c]) => [slot, c.name]),
  missing: () => [...missing],
  overlays: () => [...ws.overlays.keys()],
  problems: () => ws.problems,
  errors: () => [...ws.copies.entries()].flatMap(([k, c]) => (c.copy.errors ?? []).map((e) => `${k}: ${e}`)),
  screenText: (t) => {
    const v = ws.terminals.get(t);
    const total = v?.rows(0, 0)?.total ?? 0;
    const r = v?.rows(Math.max(0, total - 128), 128);
    return r ? r.rows.map((row) => row.cells.map((c) => c.text || " ").join("").trimEnd()).join("\n") : null;
  },
};
document.body.dataset.ready = "1";
