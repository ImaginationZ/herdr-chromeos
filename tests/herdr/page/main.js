// The herdr module's end-to-end page: one screen of the app over the in-app
// core. A WebSocket to the test server carries the core's bytes (the test
// server hands its other end to core.serve), Doriterm's HcConnection speaks
// over it, and src/herdr/herdr.ts runs the window. herdr-app's own
// sheet-tabs, sheet-side and confirm mods render in the main layout's blocks
// (layouts/main.json) and overlays, as herdr-app's window places them
// (src/window.rs render_slot, render_overlays), cut down to those blocks.
// ?side=0 leaves the sidebar's mod out. window.__e2e gives the test the
// module, the overlays opened and the copies.

import { config, missing } from "../../../src/kit/element.js";
import { mountCopy } from "../../../src/kit/host.js";
import * as herdr from "herdr";
import { HcConnection } from "../../../upstream/doriterm/packages/client/src/connection.ts";

const HOME = "/upstream/herdr-app/defaults/";
config.assets = HOME;
const MODS = ["sheet-tabs", "confirm", "sheet-side", "machine-add", "new-menu", "menu"];
const params = new URLSearchParams(location.search);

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

const modJson = {};
await Promise.all(MODS.map(async (m) => {
  const r = await fetch(`${HOME}mods/${m}/mod.json`);
  if (r.ok) modJson[m] = await r.json();
}));
const loadMod = async (name) => (await import(`${HOME}mods/${name}/main.js`)).default;

const overlays = {};
const opened = [];
const copies = {};
const el = (style, ...kids) => {
  const node = document.createElement("div");
  Object.assign(node.style, { boxSizing: "border-box", position: "relative" }, style);
  node.append(...kids);
  return node;
};

let layoutFrame = () => {};
const connection = await HcConnection.open(await socketLink(`ws://${location.host}/core`));
const app = herdr.startHerdr({
  connection,
  tickMs: 100,
  hooks: {
    modJson: (name) => modJson[name] ?? null,
    openOverlay: (id, spec) => void openOverlay(id, spec),
    closeOverlay,
    changed: (key) => key === "layout" || key === "theme" ? layoutFrame() : null,
  },
});
await app.idle();
const theme = () => herdr.theme();
const t0 = theme();
config.tokens = { background: t0.background, foreground: t0.foreground, border: t0.border };

// What herdr-app's root and ShellRoot set for every mod (window.rs:6200-6210, herdr-shell root.rs:861).
const ROOT_TEXT = { fontFamily: "Geist, sans-serif", color: t0.foreground, fontSize: "16px", lineHeight: "1.618" };

// ---- the main layout's frame: the sidebar's blocks, the `tabs` block and the sheet ----
const block = () => el({ width: "100%", height: "100%" });
const sideBlocks = { top: block(), spaces: block(), agents: block(), foot: block() };
const sidebar = el({ flex: "none", display: "flex", flexDirection: "column", minHeight: "0" },
  el({ height: "46px", flex: "none" }, sideBlocks.top),
  el({ flex: "1", minHeight: "90px", borderBottom: `1px solid ${t0.border}` }, sideBlocks.spaces),
  el({ flex: "1", minHeight: "90px" }, sideBlocks.agents),
  el({ height: "32px", flex: "none" }, sideBlocks.foot));
for (const [part, node] of Object.entries(sideBlocks)) node.dataset.block = `sidebar-${part}`;
const tabsBlock = block();
tabsBlock.dataset.block = "tabs";
const sheetBody = el({ flex: "1", padding: "14px 18px", color: t0.dim, fontSize: "12px", fontFamily: "monospace", whiteSpace: "pre" });
const sheet = el({ flex: "1", display: "flex", background: t0.background, borderRadius: "11px", overflow: "hidden" }, sheetBody);
const work = el({ flex: "1", minWidth: "0", display: "flex", flexDirection: "column" },
  el({ height: "46px", flex: "none" }, tabsBlock),
  el({ flex: "1", display: "flex", minHeight: "0" }, el({ width: "8px", flex: "none" }), sheet, el({ width: "8px", flex: "none" })),
  el({ height: "8px", flex: "none" }));
const frame = el({ position: "absolute", inset: "0", display: "flex", background: t0.chrome, ...ROOT_TEXT }, sidebar, work);

const find = (node, id) => node?.id === id ? node : (node?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null;
layoutFrame = () => {
  const s = find(herdr.layout(), "sidebar");
  sidebar.style.display = s?.hidden ? "none" : "flex";
  sidebar.style.width = `${s?.size?.px ?? 268}px`;
};
function showSheet() {
  const space = herdr.spaces().find((x) => x.active);
  const tab = space?.tabs.find((t) => t.active);
  const lead = herdr.panes().find((p) => p.tab === tab?.id);
  sheetBody.textContent = space ? `${space.machine} · ${space.name} · ${tab?.id ?? "no tab"}\n${lead?.terminal ?? ""}` : "no space";
}

// ---- overlays (window.rs:5392-5450): a dialog dims the window and centers its body; a popup sits at its anchor ----
async function openOverlay(id, spec) {
  opened.push([id, spec]);
  if (!spec.mod || !["confirm", "sheet-side"].includes(spec.mod)) return; // toasts and other mods: logged only
  const View = await loadMod(spec.mod);
  const dialog = spec.kind === "dialog";
  const body = el({ width: `${spec.width ?? 420}px`, maxHeight: `${innerHeight * 0.85}px`, background: t0.popover,
    border: `1px solid ${t0.border}`, borderRadius: "8px", overflow: "hidden", display: "flex",
    ...(spec.height ? { height: `${spec.height}px` } : {}),
    ...(dialog ? {} : { position: "absolute", left: `${spec.x ?? 12}px`, top: `${spec.y ?? 46}px` }) });
  const content = el({ height: "auto", minHeight: "0", flex: "1", display: "flex", flexDirection: "column" });
  body.append(content);
  body.dataset.overlay = id;
  body.addEventListener("mousedown", (e) => e.stopPropagation());
  const scrim = el({ position: "absolute", inset: "0", ...(dialog ? { background: "#00000059", display: "flex", alignItems: "center", justifyContent: "center" } : {}), ...ROOT_TEXT }, body);
  if (!spec.modal) scrim.addEventListener("mousedown", () => herdr.closeOverlay(id));
  document.body.append(scrim);
  overlays[id] = { scrim, copy: mountCopy(content, View, { name: spec.mod, props: { ...spec.props, overlay: id } }) };
  copies[`overlay:${spec.mod}`] = overlays[id].copy;
}
function closeOverlay(id) {
  overlays[id]?.copy.close();
  overlays[id]?.scrim.remove();
  delete overlays[id];
}

document.body.append(frame);
layoutFrame();
copies["sheet-tabs"] = mountCopy(tabsBlock, await loadMod("sheet-tabs"), { name: "sheet-tabs", props: undefined });
if (params.get("side") !== "0") {
  const Side = await loadMod("sheet-side");
  for (const part of ["top", "spaces", "agents", "foot"]) copies[`sheet-side:${part}`] = mountCopy(sideBlocks[part], Side, { name: "sheet-side", props: { part } });
}
setInterval(showSheet, 100);

window.__e2e = {
  herdr, app, opened, copies,
  missing: () => [...missing],
  overlays: () => Object.keys(overlays),
  errors: () => Object.entries(copies).flatMap(([k, c]) => c.errors.map((e) => `${k}: ${e}`)),
};
document.body.dataset.ready = "1";
