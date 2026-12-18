// The helpers (docs/in-app-linux.md, *Helpers*): `hc`, `nc` and the
// build's components' commands (`tailscale`, `wg`, `wg-quick`, `xray`) in
// the in-app Linux are one small program (linux/helper/), which connects to
// HELPER_ADDRESS. The page answers that connection here and never sends it
// out: it runs the Go side's command of the helper's name with
// herdrSsh.shell, as one of This computer's terminals would, and passes
// the bytes both ways. The frames are the helper's (linux/helper/src/main.rs).
//
// A terminal's input goes to the Go side as it is typed; what its command
// did not read comes back at the end (`pending`) and goes to the terminal
// again (`giveBack`), so type-ahead is bash's. A piped stdin is read only
// while the command waits on it (`wants`), and ends with the helper's end
// of input.

import type { TcpCarrier } from "../../src/carrier/carrier.ts";

/** What the Go side's command gets: which streams are the terminal, and where its output goes. */
export interface HelperSpec {
  argv: string[];
  /** The helper's working folder: the Go side's command runs there when it is in the home. */
  cwd: string;
  cols: number;
  rows: number;
  stdinPipe: boolean;
  stdoutPipe: boolean;
  stderrPipe: boolean;
  write(bytes: Uint8Array): void;
  writeErr(bytes: Uint8Array): void;
  /** The terminal itself, as a terminal's echo goes there and not to stdout. */
  writeTerminal(bytes: Uint8Array): void;
  wants(waiting: boolean): void;
  /** The end: its status, and what was typed at the terminal and not read. */
  exit(status: number, pending?: Uint8Array): void;
}

export interface HelperProgram {
  input(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  end(): void;
  kill(): void;
}

/** Starts the Go side's command (app/boot.ts: herdrSsh.shell with the shell host); an error for one it lacks. */
export type RunHelper = (spec: HelperSpec) => HelperProgram | { error: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

function frame(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + body.byteLength);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, body.byteLength, true);
  out.set(body, 5);
  return out;
}

/** Puts bytes back in the in-app Linux terminal of that id (HERDR_TTY, app/linux/worker.ts). */
export type GiveBack = (tty: number, bytes: Uint8Array) => void;

/** One helper's connection, answered in the page. */
export function helperCarrier(run: RunHelper, giveBack: GiveBack = () => {}): TcpCarrier {
  let data: (b: Uint8Array) => void = () => {};
  const early: Uint8Array[] = [];
  let listening = false;
  const push = (b: Uint8Array) => (listening ? data(b) : early.push(b));
  let buf = new Uint8Array(0);
  let program: HelperProgram | null = null;
  let done = false;
  let closed = false;
  // The helper closes the connection once it has the exit frame; the page never closes it first,
  // so nothing the helper still writes fails.
  const finish = (status: number) => {
    if (done) return;
    done = true;
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, status, true);
    push(frame(4, b));
  };
  const onFrame = (type: number, body: Uint8Array) => {
    const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    if (type === 0) {
      const flags = body[4]!;
      const [cwd = "", tty = "", ...argv] = dec.decode(body.subarray(5)).split("\0").slice(0, -1);
      const started = run({
        argv,
        cwd,
        cols: dv.getUint16(0, true),
        rows: dv.getUint16(2, true),
        stdinPipe: (flags & 1) === 0,
        stdoutPipe: (flags & 2) === 0,
        stderrPipe: (flags & 4) === 0,
        write: (b) => !done && push(frame(1, new Uint8Array(b))),
        writeErr: (b) => !done && push(frame(5, new Uint8Array(b))),
        writeTerminal: (b) => !done && push(frame(7, new Uint8Array(b))),
        wants: (waiting) => !done && push(frame(6, Uint8Array.of(waiting ? 1 : 0))),
        exit: (status, pending) => {
          if (pending?.byteLength && /^\d+$/.test(tty)) giveBack(Number(tty), new Uint8Array(pending));
          finish(status);
        },
      });
      if ("error" in started) {
        push(frame(5, enc.encode(`${argv[0]}: ${started.error}\n`)));
        finish(127);
      } else program = started;
    } else if (type === 1) program?.input(body);
    else if (type === 2) program?.resize(dv.getUint16(0, true), dv.getUint16(2, true));
    else if (type === 3) program?.end();
  };
  return {
    write(bytes) {
      if (done || closed) return;
      const joined = new Uint8Array(buf.byteLength + bytes.byteLength);
      joined.set(buf);
      joined.set(bytes, buf.byteLength);
      buf = joined;
      while (buf.byteLength >= 5) {
        const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1, true);
        if (buf.byteLength < 5 + len) break;
        const type = buf[0]!;
        const body = buf.slice(5, 5 + len);
        buf = buf.slice(5 + len);
        onFrame(type, body);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      // The helper went away first (Ctrl+C ended it, or its reader did): so does the command.
      if (!done) program?.kill();
      done = true;
    },
    onData(listener) {
      data = listener;
      listening = true;
      for (const b of early.splice(0)) listener(b);
    },
    // The page never ends the stream first (finish).
    onEnd() {},
  };
}
