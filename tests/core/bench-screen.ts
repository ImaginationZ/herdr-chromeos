// Not a test: what a screen of This computer's terminals costs, 5000 lines of
// 160 columns at 200 x 50 (bun tests/core/bench-screen.ts [history bytes]).
import { EnginePool } from "../../upstream/doriterm/packages/ghostty-wasm/src/engine-pool.ts";
import { loadGhosttyWasm } from "../../upstream/doriterm/packages/ghostty-wasm/node_modules/@wterm/ghostty/dist/index.js";
import { SCREEN_HISTORY_BYTES, Screen } from "../../src/core/screen.ts";

const pool = new EnginePool(() => loadGhosttyWasm(new URL("../../upstream/doriterm/packages/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href));
const enc = new TextEncoder();
const core = await pool.core({ scrollbackLimit: Number(process.argv[2] ?? SCREEN_HISTORY_BYTES) });
const s = new Screen(core, 200, 50);
const line = (i: number) => `\x1b[32m${i}\x1b[0m ${"lorem ipsum dolor ".repeat(8)}\x1b[1;34mend\x1b[0m\r\n`;
let bytes = 0;
let t = performance.now();
for (let i = 0; i < 5000; i++) {
  const b = enc.encode(line(i));
  bytes += b.byteLength;
  s.write(b);
}
const writeMs = performance.now() - t;
console.log("history rows", core.getScrollbackCount());
const mem = (s.core as unknown as { wasm: { exports: { memory: WebAssembly.Memory } } }).wasm.exports.memory.buffer.byteLength;
t = performance.now();
const p0 = s.paint(0, false);
const paint0 = performance.now() - t;
t = performance.now();
const p2000 = s.paint(2000, true);
const paint2000 = performance.now() - t;
t = performance.now();
s.write(enc.encode("\x1b[?1049h\x1b[Hfull"));
const capture = performance.now() - t;
t = performance.now();
s.text(1000);
const read = performance.now() - t;
console.log({ bytes, writeMs: writeMs.toFixed(1), mbPerS: (bytes / 1e6 / (writeMs / 1000)).toFixed(1), memoryMiB: (mem / 1048576).toFixed(1), paint0Ms: paint0.toFixed(1), paint0Bytes: p0.byteLength, paint2000Ms: paint2000.toFixed(1), paint2000Bytes: p2000.byteLength, captureMs: capture.toFixed(1), read1000Ms: read.toFixed(1) });
s.dispose();
