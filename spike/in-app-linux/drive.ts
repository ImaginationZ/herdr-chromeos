// The in-app Linux spike (PLAN.md, *In-app Linux*), end to end in the app's
// test page: a test tailnet (go/cmd/testtailnet) whose peer's port 22 is a
// testsshd with -sh, the app's own device signed in from This computer's
// terminal, then bash, coreutils and OpenSSH on @wasmer/sdk in the same page
// (linux.js), and the three questions:
//
//   1. WASIX OpenSSH, its TCP through the app's carrier opener, reaches the
//      peer over the tailnet and runs a command there.
//   2. Helpers: `tailscale status` and `hc machine ls` typed in bash run the
//      Go side's commands; the terminal's size and Ctrl+C pass through.
//   3. On demand: after close, the workers and the memory are back to before.
//
//   node scripts/build-iwa.mjs --test && rm -rf spike/in-app-linux/www && cp -r dist/iwa spike/in-app-linux/www
//   sh spike/in-app-linux/helper/build.sh && sh spike/in-app-linux/prepare.sh
//   bun spike/in-app-linux/drive.ts          # the SDK in a worker; IN_PAGE=1 or FRAME=1 to compare
//
// docs/spike-in-app-linux.md has the results.

import { readFileSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { root, startTestSshd } from "../../tests/support.ts";
import { load, log, screenOf, screenShows, skipWelcome, spaceHere, startRig, STEP, typeIn, watch } from "./harness.gen.ts";

const PEER = "tailpeer";
// Where the SDK runs: a dedicated worker (worker-host.js, the default), the
// app's page itself (IN_PAGE=1) or a frame of its own (FRAME=1).
const MODULE = process.env.IN_PAGE ? "/spike/linux.js" : process.env.FRAME ? "/spike/frame-host.js" : "/spike/worker-host.js";
const out = join(root, "spike/in-app-linux/results");
await mkdir(out, { recursive: true });
const results: Record<string, unknown> = { date: new Date().toISOString() };
const step = (n: string, what: string) => log(`ok ${n}: ${what}`);

const sshd = await startTestSshd(["-sh"]);
const rig = await startRig({
  args: [...LAUNCH_ARGS, "--ignore-certificate-errors", "--enable-blink-features=ForceEagerMeasureMemory", "--js-flags=--expose-gc"],
  connectSrc: "http://127.0.0.1:* ws://127.0.0.1:*",
});
const tn = Bun.spawn([join(root, "dist/testtailnet"), "-ssh", sshd.address, "-peer", PEER], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
let failed = false;
const problemsSeen: string[] = [];

/** All renderers' resident memory, from /proc (one page is open). */
async function rendererRss(): Promise<number> {
  let kb = 0;
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const cmd = await readFile(`/proc/${pid}/cmdline`, "utf-8").catch(() => "");
    if (!cmd.includes("--type=renderer")) continue;
    const st = await readFile(`/proc/${pid}/status`, "utf-8").catch(() => "");
    kb += Number(/VmRSS:\s+(\d+)/.exec(st)?.[1] ?? 0);
  }
  return Math.round(kb / 1024);
}

try {
  const reader = tn.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("testtailnet exited before it was ready");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const world = JSON.parse(text.split("\n")[0]!) as { control: string; peer: string; peerIP: string };
  log(`tailnet: control ${world.control}, ${world.peer} at ${world.peerIP}`);

  const ctx = await rig.browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await ctx.newPage();
  const problems: string[] = problemsSeen;
  watch(page, problems);
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    const t = m.text();
    if (/wasmer|spike|linux/i.test(t)) log(`page: ${t.slice(0, 300)}`);
  });
  await load(rig, page);
  await skipWelcome(page, STEP);
  const here = await spaceHere(page);

  // The app's own device joins the test tailnet, as the owner would.
  await typeIn(page, here, `tailscale up --login-server=${world.control}\n`);
  await screenShows(page, here, "To authenticate, visit:", 3 * STEP);
  let url = "";
  for (const end = Date.now() + STEP; !url; await page.waitForTimeout(200)) {
    const joined = (await screenOf(page, here)).split("\n").map((r) => r.trim()).join("");
    url = /http:\/\/127\.0\.0\.1:\d+\/auth\/[0-9a-f]+/.exec(joined)?.[0] ?? "";
    if (Date.now() > end) throw new Error("no login URL on the screen");
  }
  if (!(await fetch(`${world.control}/test/complete?url=${encodeURIComponent(url)}`)).ok) throw new Error("sign-in failed");
  await screenShows(page, here, "Success.", 3 * STEP);
  step("0", "the app's device is on the test tailnet");

  // Before the in-app Linux: the baseline for question 3.
  const measure = async (label: string) => {
    await page.evaluate(() => (globalThis as any).gc?.());
    await page.waitForTimeout(1500);
    const heap = await page.evaluate(() => (performance as any).memory?.usedJSHeapSize ?? 0);
    const v = { label, mainHeapMB: Math.round(heap / 1e6), playwrightWorkers: page.workers().length, rendererRssMB: await rendererRss() };
    log(`memory ${label}: ${JSON.stringify(v)}`);
    return v;
  };
  const before = await measure("before");

  // Start: bash on its terminal, with OpenSSH's files in its home.
  const key = readFileSync(sshd.keyPath, "utf-8");
  const t0 = Date.now();
  const timings = await page.evaluate(async ({ key, MODULE }) => {
    const m = await import(MODULE);
    (globalThis as any).spikeLinuxModule = m;
    const linux = await m.start({
      cols: 100,
      rows: 30,
      files: {
        "/workspace/.ssh/id_ed25519": key,
        "/workspace/.ssh/config": "Host *\n  StrictHostKeyChecking accept-new\n  UserKnownHostsFile /workspace/.ssh/known_hosts\n  IdentityFile /workspace/.ssh/id_ed25519\n",
      },
    });
    (globalThis as any).spikeLinux = linux;
    (globalThis as any).spikeStats = async () => JSON.parse(JSON.stringify(linux.stats ? await linux.stats() : m.stats));
    return { sdk: linux.timings.sdk, started: linux.timings.started };
  }, { key, MODULE });
  results.mode = MODULE;
  const lx = {
    type: (s: string) => page.evaluate((s) => (globalThis as any).spikeLinux.type(s), s),
    screen: () => page.evaluate(() => (globalThis as any).spikeLinux.screen() as string),
    clear: () => page.evaluate(() => (globalThis as any).spikeLinux.clear()),
    resize: (c: number, r: number) => page.evaluate(([c, r]) => (globalThis as any).spikeLinux.resize(c, r), [c, r]),
    stats: () => page.evaluate(() => (globalThis as any).spikeStats()),
  };
  const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r/g, "");
  const shows = async (want: string | RegExp, timeout = STEP) => {
    const end = Date.now() + timeout;
    for (;;) {
      const s = plain(await lx.screen());
      if (typeof want === "string" ? s.includes(want) : want.test(s)) return s;
      if (Date.now() > end) {
        const ex = await page.evaluate(() => Promise.race([(globalThis as any).spikeLinux.exited.then((o: any) => JSON.stringify({ code: o.code, reason: o.reason, stderr: o.stderr })), new Promise((r) => setTimeout(() => r("running"), 200))]));
        throw new Error(`${want} did not show in the in-app Linux (process: ${ex}); screen:\n${s.slice(-2500)}`);
      }
      await page.waitForTimeout(100);
    }
  };
  await shows("linux$ ");
  results.start = { ...timings, promptAfterMs: Date.now() - t0 };
  step("start", `bash's prompt ${Date.now() - t0} ms after start (SDK ready in ${timings.sdk} ms)`);
  const during = await measure("running");

  // 1. OpenSSH over the tailnet, through the app's carrier opener.
  await lx.clear();
  let t = Date.now();
  await lx.type(`ssh -n -o ConnectTimeout=30 tester@${PEER} 'echo over-wasix-$((6*7)); uname -n'; echo "ssh-status=$?"\n`);
  const s1 = await shows(/ssh-status=\d+/, 3 * STEP);
  const nMs = Date.now() - t;
  // Without -n: ssh reads the terminal too. testsshd ends a command only at its stdin's end (it
  // hands the channel to exec.Cmd as stdin, and Run waits for that copy), so this waits for a key.
  await lx.clear();
  const t1b = Date.now();
  await lx.type(`ssh tester@${PEER} 'echo with-tty-stdin'; echo "ssh2-status=$?"\n`);
  let withStdin = "ended";
  try {
    await shows(/ssh2-status=\d+/, 8000);
  } catch {
    withStdin = "still running 8 s after the command there ended";
    await lx.type("\n");
    try { await shows(/ssh2-status=\d+/, 5000); withStdin += "; ended after Enter"; } catch {
      await lx.type("\x04");
      try { await shows(/ssh2-status=\d+/, 5000); withStdin += "; ended after Ctrl+D"; } catch {
        await lx.type("\x03");
        try { await shows(/ssh2-status=\d+/, 5000); withStdin += "; ended after Ctrl+C"; } catch { withStdin += "; never ended"; }
      }
    }
  }
  results.q1stdin = { withStdin, ms: Date.now() - t1b, screen: plain(await lx.screen()).trim().split("\n").slice(-4) };
  log(`q1 without -n: ${withStdin}`);
  if (!s1.includes("over-wasix-42") || !s1.includes("ssh-status=0")) throw new Error(`question 1: ${s1.slice(-1500)}`);
  const st1 = await lx.stats();
  if (!st1.carriers.includes(`${PEER}:22`)) throw new Error(`question 1: no carrier to ${PEER}:22: ${JSON.stringify(st1)}`);
  results.q1 = { ms: nMs, carriers: st1.carriers, screen: s1.trim().split("\n").slice(-4) };
  step("1", `OpenSSH ran a command on ${PEER} over the tailnet in ${nMs} ms (carriers: ${st1.carriers.join(", ")})`);

  // 2a. Helpers: the Go side's tailscale and hc, their output in bash, in a pipe too.
  await lx.clear();
  t = Date.now();
  await lx.type(`tailscale status; echo "ts-status=$?"\n`);
  const s2 = await shows(/ts-status=\d+\nlinux\$ $/);
  if (!s2.includes(world.peerIP) || !s2.includes(PEER) || !s2.includes("ts-status=0")) throw new Error(`tailscale status: ${s2}`);
  const tsMs = Date.now() - t;
  await lx.clear();
  await lx.type(`hc machine ls; echo "hc-status=$?"\n`);
  const s3 = await shows(/hc-status=\d+\nlinux\$ $/);
  await lx.clear();
  await lx.type(`tailscale status | wc -l; n=$(tailscale ip -4); echo "ip=$n"\n`);
  const s4 = await shows(/ip=\S+\nlinux\$ $/);
  results.q2a = { tailscaleStatusMs: tsMs, tailscaleStatus: s2.trim().split("\n"), hcMachineLs: s3.trim().split("\n"), pipe: s4.trim().split("\n") };
  step("2a", `tailscale status (${tsMs} ms), hc machine ls, and a pipe and $(…): ${JSON.stringify(s4.trim().split("\n").slice(-3))}`);

  // 2b. The terminal's size and its input: Go's ssh into the peer's PTY shell (testsshd -sh: `size`).
  await lx.clear();
  await lx.type(`herdr-sh 'ssh-keygen -y'\n`);
  const s5 = await shows(/(ssh-ed25519|ecdsa-sha2-nistp256) \S+[\s\S]*linux\$ $/);
  const deviceKey = /(ssh-ed25519|ecdsa-sha2-nistp256) \S+/.exec(s5)![0];
  await appendFile(join(sshd.scratch, ".ssh/authorized_keys"), `${deviceKey}\n`).catch(async () => {
    await mkdir(join(sshd.scratch, ".ssh"), { recursive: true });
    await writeFile(join(sshd.scratch, ".ssh/authorized_keys"), `${deviceKey}\n`);
  });
  await appendFile(sshd.authorizedKeys, `${deviceKey}\n`);
  await lx.clear();
  await lx.type(`herdr-sh ssh tester@${PEER}\n`);
  const s6 = await shows(/yes\/no|you said|\$ $/, 2 * STEP);
  if (/yes\/no/.test(s6)) await lx.type("yes\n");
  await page.waitForTimeout(1500);
  results.q2bLogin = plain(await lx.screen()).trim().split("\n").slice(-6);
  log(`q2b login: ${JSON.stringify(results.q2bLogin)}`);
  await lx.clear();
  await lx.type("size\r");
  const s7 = await shows(/\d+\s*[x×,]\s*\d+|cols|rows/i);
  await lx.resize(90, 20);
  await page.waitForTimeout(800);
  await lx.clear();
  await lx.type("size\r");
  const s8 = await shows(/90|20/);
  await lx.type("exit\r");
  await shows(/linux\$ $/, STEP);
  results.q2b = { sizeBefore: s7.trim().split("\n").slice(-2), sizeAfterResize: s8.trim().split("\n").slice(-2) };
  step("2b", `size through the helper: ${JSON.stringify(results.q2b)}`);

  // 2c. Ctrl+C: a long command in the Go side, interrupted from bash's terminal.
  await lx.clear();
  t = Date.now();
  await lx.type(`tailscale ping -c 30 --until-direct=false ${PEER}; echo "after-ctrl-c=$?"\n`);
  await page.waitForTimeout(3000);
  const tc = Date.now();
  await lx.type("\x03");
  const s9 = await shows(/after-ctrl-c=\d+/, 10_000);
  results.q2c = { interruptedAfterMs: Date.now() - tc, screen: s9.trim().split("\n").slice(-6) };
  await lx.clear();
  await lx.type("echo still-here\n");
  await shows("still-here");
  step("2c", `Ctrl+C ended the Go side's command ${Date.now() - tc} ms after it was typed; bash is still there`);
  results.helpers = (await lx.stats()).helpers;
  await page.evaluate(() => {
    (globalThis as any).spikeStats = undefined;
  });

  // 3. On demand: close the in-app Linux, then measure again.
  t = Date.now();
  await page.evaluate(() => (globalThis as any).spikeLinux.close());
  const closeMs = Date.now() - t;
  await page.waitForTimeout(3000);
  const after = await measure("after close");
  // Let go of every reference, collect, and press: what stays is held, not just not yet freed.
  const cdp = await page.context().newCDPSession(page);
  const settle = async (label: string) => {
    await page.evaluate(() => {
      (globalThis as any).spikeLinux = undefined;
    });
    for (let i = 0; i < 3; i++) {
      await cdp.send("HeapProfiler.collectGarbage");
      await cdp.send("Memory.simulatePressureNotification", { level: "critical" });
      await page.waitForTimeout(2000);
    }
    return measure(label);
  };
  const settled = await settle("after close, collected");
  // Start and close three more times: a leak grows each time, a cache does not.
  const cycles = [];
  for (let i = 1; i <= 3; i++) {
    await page.evaluate(async () => {
      const m = (globalThis as any).spikeLinuxModule;
      const l = await m.start({});
      for (let k = 0; k < 100 && !l.screen().includes("linux$ "); k++) await new Promise((r) => setTimeout(r, 100));
      await l.type("echo cycle; ls /etc\n");
      for (let k = 0; k < 100 && !l.screen().includes("passwd"); k++) await new Promise((r) => setTimeout(r, 100));
      await l.close();
    });
    cycles.push(await settle(`cycle ${i}, collected`));
  }
  results.q3 = { closeMs, before, during, after, settled, cycles };
  step("3", `closed in ${closeMs} ms; workers ${during.playwrightWorkers} → ${after.playwrightWorkers}, main heap ${during.mainHeapMB} → ${after.mainHeapMB} MB (before: ${before.mainHeapMB} MB), renderer RSS ${during.rendererRssMB} → ${after.rendererRssMB} MB (before: ${before.rendererRssMB} MB), collected ${settled.rendererRssMB} MB, after 3 more cycles ${cycles.map((c) => c.rendererRssMB).join(", ")} MB`);

  // The app still works after: This computer's terminal and the tailnet.
  await typeIn(page, here, "clear; tailscale status\n");
  await screenShows(page, here, `${world.peerIP}   ${PEER}`);
  step("after", "This computer's terminal and the tailnet still work");

  const real = problems.filter((p) => p !== "console: Failed to load resource: net::ERR_CONNECTION_REFUSED");
  results.problems = real;
  log(`in-app Linux spike: PASS${real.length ? ` (page problems: ${real.length})` : ""}`);
} catch (e) {
  failed = true;
  results.error = String((e as Error)?.stack ?? e);
  console.error(e);
  console.error("page problems:", JSON.stringify(problemsSeen, null, 1));
  log("in-app Linux spike: FAIL");
} finally {
  await writeFile(join(out, "run.json"), JSON.stringify(results, null, 2));
  void tn.stdin.end();
  await tn.exited;
  await rig.stop();
  await sshd.stop();
}
process.exit(failed ? 1 : 0);
