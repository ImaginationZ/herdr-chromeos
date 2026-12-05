// The herdr module's exports match herdr-app's defaults/herdr.d.ts: tsc (from
// the Doriterm checkout's dependencies) on tests/herdr/types/check.ts.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const tsc = join(root, "upstream/doriterm/node_modules/.bin/tsc");

test.skipIf(!existsSync(tsc))("src/herdr/herdr.ts exports what herdr.d.ts declares", async () => {
  const p = Bun.spawn([tsc, "-p", join(import.meta.dir, "types")], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  expect(out).toBe("");
  expect(await p.exited).toBe(0);
}, 120_000);
