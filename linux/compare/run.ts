// Runs a case file (default basic.sh) in the in-app Linux, in the spike's
// test page (spike/in-app-linux: the app's test build under the IWA's
// policy), and in Debian 13 under rootless Podman, and writes both outputs
// and their diff to linux/out/compare/. Before: spike/in-app-linux/prepare.sh
// and `node scripts/build-linux.mjs dist/linux`, which fetches the packages
// into linux/out/vendor.
//
//   bun linux/compare/run.ts [cases.sh]
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { load, skipWelcome, startRig, STEP } from "../../spike/in-app-linux/harness.gen.ts";

const root = resolve(import.meta.dir, "../..");
const cases = process.argv[2] ?? join(import.meta.dir, "basic.sh");
const name = cases.split("/").at(-1)!.replace(/\.sh$/, "");
const out = join(root, "linux/out/compare");
const pkgs = join(root, "spike/in-app-linux/www/spike/pkgs");
const EXTRA = {
  "grep.webc": "wasmer_grep-3.12.0.webc",
  "nano.webc": "wasmer_nano-8.7.1.webc",
  "less.webc": "wasmer_less-685.0.1.webc",
  "git.webc": "kilyanni_git-2.52.0.webc",
};
await mkdir(out, { recursive: true });
for (const [to, from] of Object.entries(EXTRA)) await cp(join(root, "linux/out/vendor", from), join(pkgs, to));
await cp(join(root, "spike/in-app-linux/linux.js"), join(root, "spike/in-app-linux/www/spike/linux.js"));
const script = await readFile(cases, "utf-8");

// Debian 13, its own bash, GNU coreutils, grep, less, nano and git (kept
// from an earlier run unless RENATIVE=1).
const nativeFile = join(out, `${name}.native.txt`);
const haveNative = !process.env.RENATIVE && (await readFile(nativeFile, "utf-8").catch(() => ""));
const native = haveNative ? null : spawnSync("podman", [
  "run", "--rm", "--pid=host", "-i", "-e", "HOME=/workspace", "-w", "/", "docker.io/library/debian:trixie-slim",
  "sh", "-c", "apt-get -qq update >/dev/null 2>&1 && apt-get -qq install -y bash coreutils grep less nano git >/dev/null 2>&1; mkdir -p /workspace; cd /workspace; exec bash -s",
], { input: script, encoding: "utf-8", maxBuffer: 64 << 20 });
if (native) await writeFile(nativeFile, native.stdout + (native.stderr ? `\n[stderr]\n${native.stderr}` : "") + `\n[exit ${native.status}]\n`);

const rig = await startRig({ args: LAUNCH_ARGS });
let wasix = "";
try {
  const page = await (await rig.browser.newContext()).newPage();
  page.on("pageerror", (e) => console.log(`pageerror: ${e.message}`));
  let live = "";
  page.on("console", (m) => {
    const t = m.text();
    if (t.startsWith("OUT:")) {
      live += t.slice(4);
      void writeFile(join(out, `${name}.wasix.partial.txt`), live);
    }
  });
  await load(rig, page);
  await skipWelcome(page, STEP);
  const t0 = Date.now();
  const r = (await page.evaluate(`(async () => {
    const l = await import("/spike/linux.js");
    const { wasmer, sandbox } = await l.sandboxWith({ extra: ${JSON.stringify(Object.keys(EXTRA).map((k) => `pkgs/${k}`))} });
    try { return await l.runScript(sandbox, ${JSON.stringify(script)}, { onChunk: (t) => console.log("OUT:" + t) }); }
    finally { await sandbox.close(); await wasmer.close(); }
  })()`)) as { stdout: string; stderr: string; code: number; reason: string };
  wasix = r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : "") + `\n[exit ${r.code} ${r.reason}]\n`;
  console.log(`in-app Linux: ${Date.now() - t0} ms`);
} finally {
  await rig.stop();
}
await writeFile(join(out, `${name}.wasix.txt`), wasix);
const diff = spawnSync("diff", ["-u", join(out, `${name}.native.txt`), join(out, `${name}.wasix.txt`)], { encoding: "utf-8" });
await writeFile(join(out, `${name}.diff`), diff.stdout);
console.log(`${name}: ${diff.stdout.split("\n").filter((l) => /^[-+][^-+]/.test(l)).length} differing lines; linux/out/compare/${name}.diff`);
