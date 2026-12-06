// The in-app core: the part of hc (herdr-core) that acts as a hub for the
// machines it added, ported to TypeScript (docs/in-app-core.md). Each machine
// is reached over a link the app opens. Given `spawn`, it also runs This
// computer's terminals (local.ts), each a program the app starts.

import { cleanName } from "./addr.ts";
import { memoryLinkPair, type ByteLink } from "./link.ts";
import { LocalTerminals, type Spawn } from "./local.ts";
import type { Machine } from "./machines.ts";
import type { ScreenLoader } from "./screen.ts";
import { forget, startAll } from "./remote.ts";
import { Core, TIMING, randomHex, type CoreInfo, type CoreStorage, type Doc, type OpenLink, type Saved, type Timing } from "./runtime.ts";
import { serve } from "./server.ts";

export type { ByteLink } from "./link.ts";
export type { Machine } from "./machines.ts";
export type { CoreInfo, CoreStorage, Doc, OpenLink, Saved, Timing } from "./runtime.ts";
export type { Program, ProgramIo, ProgramSpec, SavedTerminals, Spawn } from "./local.ts";
export type { ScreenCore, ScreenLoader } from "./screen.ts";
export { SCREEN_HISTORY_BYTES } from "./screen.ts";
export { TIMING, VERSION } from "./runtime.ts";

export interface InAppCore {
  readonly info: CoreInfo;
  /** A new client connection: the client's end of an in-memory link. */
  connect(): ByteLink;
  /** Serves a client on any link. */
  serve(link: ByteLink): void;
  /** Lets go of every line (the app is closing). Saved machines stay saved. */
  stop(): Promise<void>;
  /**
   * Lets go of every line until `resume`, keeping the machines (the app's
   * window has been hidden for long). Clients should go too: their streams
   * are closed, and mirrored terminals leave as `removed`.
   */
  release(): void;
  /** Keeps every machine's line up again, as at start. */
  resume(): void;
  /** For tests: the state the port keeps. */
  readonly core: Core;
}

export interface CoreOptions {
  storage: CoreStorage;
  openLink: OpenLink;
  /** This core's name, as machines call it (cleaned, as hc cleans a host name). */
  name: string;
  timing?: Partial<Timing>;
  log?: (message: string) => void;
  /** Starts a program for a terminal here; without it, this core runs no terminals. */
  spawn?: Spawn;
  /** The program a terminal runs when it names none (hc: the user's shell). */
  shell?: string[];
  /** Makes the screen each terminal here keeps (the window's ghostty engine); without it, output is replayed. */
  screens?: ScreenLoader;
  /** A terminal's cwd when it names none. */
  home?: string;
}

/** Loads the core's identity, machines and documents, and starts keeping each machine's line up. */
export async function startCore(opts: CoreOptions): Promise<InAppCore> {
  const saved: Saved = await opts.storage.load();
  let info = saved.core;
  if (!info || typeof info.id !== "string" || !/^[0-9a-f]{32}$/.test(info.id)) {
    info = { id: randomHex(), name: cleanName(opts.name) };
    await opts.storage.saveCore(info);
  } else if (info.name !== cleanName(opts.name)) {
    info = { id: info.id, name: cleanName(opts.name) };
    await opts.storage.saveCore(info);
  }
  const machines: Machine[] = (saved.machines ?? []).map((m) => ({
    name: m.name,
    target: m.target,
    via: m.via ?? false,
    temporary: m.temporary ?? false,
    session: m.session ?? null,
    id: m.id,
    host: m.host,
    version: m.version,
    keeps_running_after_logout: m.keeps_running_after_logout ?? null,
    logout_linger_user: m.logout_linger_user ?? null,
  }));
  const docs = new Map<string, Doc>(Object.entries(saved.docs ?? {}));
  const core = new Core({
    info,
    timing: { ...TIMING, ...opts.timing },
    storage: opts.storage,
    openLink: opts.openLink,
    machines,
    docs,
    log: opts.log ?? ((m) => console.warn(m)),
  });
  if (opts.spawn) {
    core.local = new LocalTerminals(core, opts.spawn, opts.shell ?? ["sh"], opts.home ?? "/", opts.screens);
    core.local.load(saved.terminals);
  }
  startAll(core);
  return {
    info,
    core,
    connect() {
      const [client, server] = memoryLinkPair();
      serve(core, server);
      return client;
    },
    serve: (link) => serve(core, link),
    async stop() {
      for (const m of [...core.machines]) {
        // As `forget`, without removing the machine.
        forget(core, m.id);
      }
      await core.saved();
      await core.local?.saved();
    },
    release() {
      for (const m of [...core.machines]) forget(core, m.id);
    },
    resume() {
      startAll(core);
    },
  };
}

/** Storage that keeps everything in memory (tests; a page without IndexedDB). */
export function memoryStorage(initial: Saved = {}): CoreStorage & { state: Saved } {
  const state: Saved = structuredClone(initial);
  return {
    state,
    load: async () => structuredClone(state),
    saveCore: async (info) => void (state.core = { ...info }),
    saveMachines: async (machines) => void (state.machines = structuredClone(machines)),
    saveDocs: async (docs) => void (state.docs = structuredClone(docs)),
    saveTerminals: async (terminals) => void (state.terminals = structuredClone(terminals)),
  };
}
