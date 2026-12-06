// The app's window: herdr-app's interface, ported (DESIGN.md, *The Herdr
// app's interface*). The herdr module (src/herdr/) runs the window's model
// over the in-app core; src/workspace/ draws the main layout
// (layouts/main.json) with herdr-app's own mods, from the patched copy of
// its defaults the build bundles (scripts/herdr-app-defaults.mjs), and
// Doriterm's terminal in each pane. The core's connection is kept up by
// CoreLink; `hc machine add` goes through the app's SSH (app/add.ts).

import { config } from "../src/kit/element.js";
import * as herdr from "../src/herdr/herdr.ts";
import type { AppWindow } from "../src/herdr/window.ts";
import { Workspace } from "../src/workspace/frame.ts";
import { withMachineAdd } from "./add.ts";
import { CoreLink } from "./core-link.ts";
import { MNT, thisComputerFiles, type Folders } from "./folders.ts";
import { homeReader, type AppHome } from "./home.ts";
import type { ShellExecResult } from "./shell-host.ts";
import type { Questions } from "./questions.ts";
import { DEFAULTS, FRAMES, MODS } from "./mods.ts";
import type { AppCore } from "./session.ts";

declare const HERDR_CARRIERS: string;

/** ?idleDetachMs= shortens deviation 15's wait in a test build (as ?hiddenReleaseMs= in app/boot.ts). */
function idleDetachMs(): number | undefined {
  const asked = Number(new URLSearchParams(location.search).get("idleDetachMs"));
  return HERDR_CARRIERS.includes("websocket-relay") && asked > 0 ? asked : undefined;
}

/** herdr-app's exec, pickers and watchFolder on this computer (src/herdr ThisComputer): the app's shell, ChromeOS's pickers. */
function thisComputer(folders: Folders, exec: NonNullable<Parameters<typeof startWindow>[0]["exec"]>): herdr.ThisComputer {
  return {
    exec,
    pickFolder: async (opts) => {
      try {
        return `${MNT}/${(await folders.pick(undefined, { reuse: true, prompt: opts.prompt })).name}`;
      } catch (e) {
        if ((e as { code?: string }).code === "ECANCELED") return null;
        throw e;
      }
    },
    pickFiles: async (opts) => (await folders.pickFiles(opts.multiple ?? false, opts.prompt))?.map((m) => `${MNT}/${m.name}`) ?? null,
    watchFolder: (path) => folders.watch(path),
  };
}

export interface AppWindowHandle {
  app: AppWindow;
  ws: Workspace;
  link: CoreLink;
  /** Opens herdr-app's Add machine as its sidebar does (`mod.open machine-add`). */
  openMachineAdd(): void;
}

export async function startWindow(o: {
  core: AppCore;
  home: AppHome;
  questions: Questions;
  root: HTMLElement;
  /** The folders picked in ChromeOS (app/folders.ts), at /mnt on this computer. */
  folders?: Folders;
  /** exec on this computer, in the app's shell (app/shell-host.ts shellExec). */
  exec?: (argv: string[], cwd: string | null, timeoutMs: number) => Promise<ShellExecResult>;
}): Promise<AppWindowHandle> {
  config.assets = DEFAULTS;
  // The mods load before the window draws, as herdr-app finds them in mods/ at start.
  const modJson: Record<string, unknown> = {};
  // deno-lint-ignore no-explicit-any
  const views: Record<string, any> = {};
  await Promise.all(
    MODS.map(async (m) => {
      const r = await fetch(`${DEFAULTS}mods/${m}/mod.json`);
      if (!r.ok) return;
      modJson[m] = await r.json();
      views[m] = (await import(/* @vite-ignore */ `${DEFAULTS}mods/${m}/main.js`)).default;
    }),
    // herdr-app's own frames, by the names its window opens them as.
    ...FRAMES.map(async (f) => {
      const r = await fetch(`${DEFAULTS}frame/${f}/mod.json`);
      if (!r.ok) return;
      modJson[`frame-${f}`] = await r.json();
      views[`frame-${f}`] = (await import(/* @vite-ignore */ `${DEFAULTS}frame/${f}/main.js`)).default;
    }),
  );
  const keysText = await (await fetch(`${DEFAULTS}keys.json`)).text();

  const link = new CoreLink(() => o.core.openHcLink());
  await link.start();
  let ws: Workspace | null = null;
  const app = herdr.startHerdr({
    core: withMachineAdd(link.core(), o.core, o.home),
    storage: localStorage,
    home: o.folders ? thisComputerFiles(homeReader(o.home), o.folders) : homeReader(o.home),
    ...(o.folders && o.exec ? { thisComputer: thisComputer(o.folders, o.exec) } : {}),
    // Settings edits ~/.ssh/config in the app's home (deviation 4).
    homeWriter: o.home,
    mods: MODS,
    systemDark: matchMedia("(prefers-color-scheme: dark)").matches,
    terminalRows: (t, from, count) => ws?.terminals.get(t)?.rows(from, count) ?? null,
    hooks: {
      modJson: (name) => modJson[name] ?? null,
      openOverlay: (id, spec) => ws?.openOverlay(id, spec),
      closeOverlay: (id) => ws?.closeOverlay(id),
      changed: () => ws?.schedule(),
      drawn: (name, args) => ws!.drawn(name, args),
      modCommand: (m, c) => ws?.modCommand(m, c) ?? false,
      terminalRunning: (address) => ws?.terminalRunning(address),
    },
  });
  await app.idle();
  o.questions.theme = () => herdr.theme() as Record<string, string>;
  ws = new Workspace({
    root: o.root,
    app,
    herdr,
    connection: link,
    views,
    modJson: (name) => modJson[name] ?? null,
    keysText: () => app.home.read("keys.json") ?? keysText,
    idleDetachMs: idleDetachMs(),
  });
  ws.render();
  link.onReconnected = () => {
    app.reconnected();
    ws?.reconnected();
  };
  return {
    app,
    ws,
    link,
    openMachineAdd: () => {
      if (!app.overlays.some((x) => x.id === "mod-machine-add")) herdr.run("mod.open", { name: "machine-add" });
    },
  };
}
