// The spike's page: the app's frame around the mods, as herdr-app's window
// draws it (src/window.rs render_slot, render_overlays; layouts/main.json),
// cut down to what the two target mods need. ?case= picks what it shows:
//   tabs     the main layout's frame with sheet-tabs in its `tabs` block
//   confirm  the same frame, and the confirm dialog opened over it
//   probe    small views of the kit's own, for the line height, inherited
//            truncation and cx.notify checks
// window.__spike gives the tests the calls log, the copies and the model.

import { config, missing } from "../../../src/kit/element.js";
import { mountCopy } from "../../../src/kit/host.js";
import { calls, changed, configure } from "./fake-herdr.js";
import { parseThemeFile, resolve } from "../../../src/herdr/settings.ts";
import { probes } from "./probe.js";
import { makeModel } from "./model.js";

const HOME = "/fixtures/home/";
config.assets = HOME;

const json = async (path) => (await fetch(HOME + path)).json();
const theme = resolve(...parseThemeFile("atom-one-dark", JSON.stringify(await json("themes/atom-one-dark.json"))));
const model = makeModel({ layout: await json("layouts/main.json"), theme });
config.tokens = { background: theme.background, foreground: theme.foreground, border: theme.border };

const copies = {};
const el = (style, ...kids) => {
  const node = document.createElement("div");
  Object.assign(node.style, { boxSizing: "border-box", position: "relative" }, style);
  node.append(...kids);
  return node;
};
const find = (node, id) => node?.id === id ? node : (node?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null;
const loadMod = async (name) => (await import(`${HOME}mods/${name}/main.js`)).default;

// What herdr-app's root and ShellRoot set for every mod (window.rs:6200-6210, herdr-shell root.rs:861):
// the UI font, the foreground, Base's md text size (16 px); GPUI's line height is phi (1.618) of the size.
const ROOT_TEXT = { fontFamily: "Geist, sans-serif", color: theme.foreground, fontSize: "16px", lineHeight: "1.618" };

// ---- the main layout's frame (only the blocks sheet-tabs reads or moves) ----
const block = el({ width: "100%", height: "100%" });
const slot = el({ height: "46px", flex: "none" }, block); // `tabs`: 46 px, its mod fills it (render_slot: size_full)
const sidebar = el({ flex: "none", display: "flex", alignItems: "center", justifyContent: "center", color: theme.dim, fontSize: "12px" });
const leftMargin = el({ width: "8px", flex: "none" });
const panel = el({ width: "368px", flex: "none", borderLeft: `1px solid ${theme.border}`, padding: "12px", color: theme.dim, fontSize: "12px" });
const sheetBody = el({ flex: "1", padding: "14px 18px", color: theme.dim, fontSize: "12px", fontFamily: "monospace" });
const sheet = el({ flex: "1", display: "flex", background: theme.background, borderRadius: "11px", overflow: "hidden" }, sheetBody, panel);
const work = el({ flex: "1", minWidth: "0", display: "flex", flexDirection: "column" },
  slot, el({ flex: "1", display: "flex", minHeight: "0" }, leftMargin, sheet, el({ width: "8px", flex: "none" })),
  el({ height: "8px", flex: "none" }));
const frame = el({ position: "absolute", inset: "0", display: "flex", background: theme.chrome, ...ROOT_TEXT }, sidebar, work);

function layoutFrame() {
  const n = (id) => find(model.layout, id);
  const s = n("sidebar");
  sidebar.style.display = s.hidden ? "none" : "flex";
  sidebar.style.width = `${s.size?.px ?? 268}px`;
  sidebar.textContent = (s.size?.px ?? 268) < 160 ? "rail" : "sidebar (sheet-side: not in this spike)";
  leftMargin.style.display = n("sheet-left-margin").hidden ? "none" : "block";
  panel.style.display = n("panel").hidden ? "none" : "block";
  panel.textContent = `panel: ${n("panel-body").active} (not in this spike)`;
  const space = model.spaces.find((x) => x.active);
  const tab = space.tabs.find((t) => t.active);
  const lead = model.panes.find((p) => p.tab === tab?.id);
  sheet.style.background = lead?.program_background ?? theme.background;
  sheetBody.textContent = `${space.machine} · ${space.name} · ${tab?.id ?? "no tab"}: ${lead?.title ?? ""}`;
}

// ---- overlays (window.rs:5392-5450): a dialog dims the window and centers its body ----
const overlays = {};
async function openOverlay(id, spec) {
  if (spec.mod !== "confirm") return; // the menus and new-menu are other mods, outside this spike: logged only
  const View = await loadMod(spec.mod);
  const vh = innerHeight;
  const body = el({ width: `${spec.width ?? 420}px`, maxHeight: `${vh * 0.85}px`, background: theme.popover,
    border: `1px solid ${theme.border}`, borderRadius: "8px", overflow: "hidden", display: "flex",
    boxShadow: "0 20px 25px -5px #0000001a, 0 8px 10px -6px #0000001a" });
  const content = el({ height: "auto", minHeight: "0", display: "flex", flexDirection: "column" }); // render_slot in an overlay
  body.append(content);
  body.dataset.overlay = id;
  body.addEventListener("mousedown", (e) => e.stopPropagation());
  const scrim = el({ position: "absolute", inset: "0", background: "#00000059", display: "flex", alignItems: "center", justifyContent: "center", ...ROOT_TEXT }, body);
  if (!spec.modal) scrim.addEventListener("mousedown", () => closeOverlay(id));
  document.body.append(scrim);
  overlays[id] = { scrim, copy: mountCopy(content, View, { name: spec.mod, props: { ...spec.props, overlay: id } }) };
  copies[spec.mod] = overlays[id].copy;
}
function closeOverlay(id) {
  overlays[id]?.copy.close();
  overlays[id]?.scrim.remove();
  delete overlays[id];
}

configure(model, {
  changed: (key) => key !== "layout" && key !== "spaces" && key !== "panes" ? null : layoutFrame(),
  openOverlay: (id, spec) => void openOverlay(id, spec),
  closeOverlay,
});

const which = new URLSearchParams(location.search).get("case") ?? "tabs";
if (which === "probe") {
  probes(document.body, ROOT_TEXT, copies);
} else {
  document.body.append(frame);
  layoutFrame();
  copies["sheet-tabs"] = mountCopy(block, await loadMod("sheet-tabs"), { name: "sheet-tabs", props: undefined });
  if (which === "confirm") {
    // What the app's own confirm() opens (window.rs:4197), here for closing a tab.
    openOverlay("overlay-confirm", { mod: "confirm", kind: "dialog", width: 380, props: {
      title: "Close tab?", detail: "Claude Code is still working in this tab. Closing it ends its terminal on crosbox.",
      command: { name: "tab.close", args: { id: "crosbox/t1" } } } });
  }
}

window.__spike = {
  calls, copies, missing, model, theme,
  /** Changes the model as the core would, then tells the copies that read `key`. */
  change(key, f) {
    f(model);
    changed(key);
  },
  errors: () => Object.values(copies).flatMap((c) => c.errors.map(String)),
};
document.body.dataset.ready = "1";
