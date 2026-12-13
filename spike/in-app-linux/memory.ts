// Question 3 in isolation: renderer memory over repeated start/close cycles,
// no tailnet. CASE: sdk (Wasmer.create + close), bash (start, echo, close),
// in a frame (default) or in the page (IN_PAGE=1).
import { readdir, readFile } from "node:fs/promises";
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { load, log, skipWelcome, startRig, STEP } from "./harness.gen.ts";

async function rendererRss(): Promise<number> {
  let kb = 0;
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const cmd = await readFile(`/proc/${pid}/cmdline`, "utf-8").catch(() => "");
    if (!cmd.includes("--type=renderer")) continue;
    kb += Number(/VmRSS:\s+(\d+)/.exec(await readFile(`/proc/${pid}/status`, "utf-8").catch(() => ""))?.[1] ?? 0);
  }
  return Math.round(kb / 1024);
}
const CASE = process.env.CASE ?? "bash";
const rig = await startRig({ args: [...LAUNCH_ARGS, "--js-flags=--expose-gc"] });
try {
  const page = await (await rig.browser.newContext()).newPage();
  page.on("pageerror", (e) => log(`pageerror: ${e.message}`));
  await load(rig, page);
  await skipWelcome(page, STEP);
  const cdp = await page.context().newCDPSession(page);
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await cdp.send("HeapProfiler.collectGarbage");
      await cdp.send("Memory.simulatePressureNotification", { level: "critical" });
      await page.waitForTimeout(1500);
    }
    return rendererRss();
  };
  const series = [await settle()];
  for (let i = 0; i < Number(process.env.CYCLES ?? 5); i++) {
    await page.evaluate(`(async () => {
      const inPage = ${!!process.env.IN_PAGE};
      const host = await import(inPage ? "/spike/linux.js" : ${JSON.stringify(process.env.WORKER ? "/spike/worker-host.js" : "/spike/frame-host.js")});
      if (${JSON.stringify(CASE)} === "sdk") {
        if (inPage) { const w = await host.Wasmer.create(); await w.close(); return; }
        const f = document.createElement("iframe"); f.hidden = true; f.src = "/spike/frame.html";
        await new Promise((r) => { f.onload = r; document.body.append(f); });
        const m = f.contentWindow.linuxModule ?? await new Promise((r) => f.contentWindow.addEventListener("linux-ready", () => r(f.contentWindow.linuxModule)));
        const w = await m.Wasmer.create(); await w.close(); f.remove(); return;
      }
      const l = await host.start(${process.env.NOCACHE ? '{ cache: false }' : '{}'});
      for (let k = 0; k < 100 && !l.screen().includes("linux$ "); k++) await new Promise((r) => setTimeout(r, 100));
      await l.type("echo cycle; ls /etc\\n");
      for (let k = 0; k < 100 && !l.screen().includes("passwd"); k++) await new Promise((r) => setTimeout(r, 100));
      await l.close();
    })()`);
    series.push(await settle());
    log(`cycle ${i + 1}: RSS ${series.at(-1)} MB, workers listed ${page.workers().length}`);
    if (process.env.IN_PAGE) {
      const mem = await page.evaluate(`(async () => { const ex = await (await import("/spike/sdk/pkg/wasmer_sdk_js.js")).default(); return Math.round(ex.memory.buffer.byteLength / 1048576); })()`);
      log(`cycle ${i + 1}: RSS ${series.at(-1)} MB, the SDK runtime's wasm memory ${mem} MB`);
    }
  }
  log(`${CASE} ${process.env.IN_PAGE ? "in page" : process.env.WORKER ? "in a worker" : "in frame"}: renderer RSS MB ${series.join(" → ")}`);
} finally {
  await rig.stop();
}
