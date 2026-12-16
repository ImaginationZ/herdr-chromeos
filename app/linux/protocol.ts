import type { HostFsRequest } from "./home-fs.ts";

// The messages between the page (app/linux/host.ts) and the in-app Linux's
// worker (app/linux/worker.ts). Bytes travel as Uint8Array copies; neither
// side holds an object of the other's realm.

export interface StartOptions {
  /** The in-app Linux's files: /linux/ in the app (scripts/build-linux.mjs). */
  base: string;
  /** The home, the user's name and the variables every program gets. */
  home: string;
  user: string;
  env: Record<string, string>;
  /** The mounts the page answers (app/linux/home-fs.ts): their paths and ids. */
  mounts: Array<{ path: string; id: number }>;
  /** The helper's commands (app/linux/helpers.ts): the Go side's herdrSsh.helpers. */
  helpers: string[];
}

export interface SpawnSpec {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  cols: number;
  rows: number;
}

export type ToWorker =
  | { t: "start"; opts: StartOptions }
  | { t: "spawn"; id: number; spec: SpawnSpec }
  | { t: "input"; id: number; b: Uint8Array }
  | { t: "resize"; id: number; cols: number; rows: number }
  | { t: "kill"; id: number }
  | { t: "run"; id: number; script: string; cwd: string }
  | { t: "opened"; id: number }
  | { t: "open-failed"; id: number; error: string }
  | { t: "carrier-data"; id: number; b: Uint8Array }
  | { t: "carrier-end"; id: number; reason?: string }
  | { t: "close" };

export type FromWorker =
  | { t: "started"; ms: number }
  | { t: "start-failed"; error: string }
  | { t: "output"; id: number; b: Uint8Array }
  | { t: "exit"; id: number; status: number }
  | { t: "spawn-failed"; id: number; error: string }
  | { t: "ran"; id: number; stdout: string; stderr: string; code: number }
  | { t: "open"; id: number; host: string; port: number }
  | { t: "carrier-write"; id: number; b: Uint8Array }
  | { t: "carrier-close"; id: number }
  | { t: "closed" }
  // From the SDK's runtime worker, passed on as it is (its reply goes into its own SharedArrayBuffer).
  | HostFsRequest;
