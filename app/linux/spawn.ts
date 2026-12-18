// This computer's terminals in the in-app Linux (docs/in-app-linux.md, *The
// in-app core's terminals*): the in-app core's `spawn`, which starts each
// terminal's program in bash there, and falls back to This computer's
// shell (go/shell) when the in-app Linux cannot start, so This computer
// always has a terminal.
//
// The core's spawn answers at once; the in-app Linux starts in about 2 s
// the first time. What is typed and every resize meanwhile wait, and go to
// whichever program then runs.

import type { Program, ProgramIo, ProgramSpec, Spawn } from "../../src/core/index.ts";
import type { InAppLinux, LinuxProgram } from "./host.ts";

/** The argv a terminal runs when none is given. */
export const LINUX_SHELL = ["bash", "-l"];

/**
 * The argv in the in-app Linux: `sh` alone, the default before the in-app
 * Linux (a kept terminal restarts with its record's argv), is the login
 * shell; a line (`bash -c`) runs in a login shell too, so ~/.profile's
 * settings hold for it as for a terminal.
 */
export function linuxArgv(argv: string[]): string[] {
  if (argv.length === 0 || (argv.length === 1 && (argv[0] === "sh" || argv[0] === "/bin/sh"))) return [...LINUX_SHELL];
  if (argv[0] === "bash" && argv[1] === "-c") return ["bash", "-lc", ...argv.slice(2)];
  return argv;
}

/** The same in This computer's shell: bash and its line become the shell's own. */
export function goArgv(argv: string[]): string[] {
  if (argv[0] !== "bash") return argv;
  const c = argv.indexOf("-c") >= 0 ? argv.indexOf("-c") : argv.indexOf("-lc");
  return c >= 0 && argv[c + 1] !== undefined ? ["sh", "-c", argv[c + 1]!] : [];
}

/**
 * The in-app core's spawn: the in-app Linux where it can run (cross-origin
 * isolation, which an IWA always has), else `fallback`, This computer's
 * shell, right away. When the in-app Linux fails to start, the terminal
 * says why in one line and runs the shell instead.
 */
export function linuxSpawn(linux: InAppLinux, fallback: Spawn, available: () => boolean = () => globalThis.crossOriginIsolated === true): Spawn {
  const enc = new TextEncoder();
  const inShell = (spec: ProgramSpec, io: ProgramIo): Program => fallback({ ...spec, argv: goArgv(spec.argv) }, io);
  return (spec, io) => {
    if (!available()) return inShell(spec, io);
    let target: Program | LinuxProgram | null = null;
    let killed = false;
    const waiting: Array<(p: Program | LinuxProgram) => void> = [];
    const to = (f: (p: Program | LinuxProgram) => void) => (target ? f(target) : waiting.push(f));
    const run = (p: Program | LinuxProgram) => {
      target = p;
      for (const f of waiting.splice(0)) f(p);
      if (killed) p.kill();
    };
    linux.spawn({ argv: linuxArgv(spec.argv), env: spec.env, cwd: spec.cwd, cols: spec.cols, rows: spec.rows }, { output: io.output, exit: (status) => io.exit(status, null) }).then(run, (e: unknown) => {
      if (killed) return io.exit(null, 9);
      io.output(enc.encode(`${(e as Error)?.message ?? e}; This computer's shell runs instead.\r\n`));
      try {
        run(inShell(spec, io));
      } catch (err) {
        io.output(enc.encode(`${(err as Error)?.message ?? err}\r\n`));
        io.exit(127, null);
      }
    });
    return {
      input: (b) => to((p) => p.input(b)),
      resize: (cols, rows) => to((p) => p.resize(cols, rows)),
      kill: () => {
        killed = true;
        target?.kill();
      },
    };
  };
}
