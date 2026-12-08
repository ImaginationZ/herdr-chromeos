// The app's Xray, end to end in Chromium: an Xray server on loopback
// (go/cmd/testxray: VLESS over REALITY, its freedom outbound to loopback) in
// front of the rig's sshd, then as the owner would, in This computer's
// terminal: a config.json written to ~/.config/xray, `xray up`, a Host in
// ~/.ssh/config whose ProxyCommand is nc to the app's SOCKS inbound, and
// `hc machine add` of that Host, a terminal there; a program outside the app
// (this test) using the app's SOCKS and HTTP inbounds as ChromeOS's proxy
// does; the window hidden long enough to let go of its machines, which keeps
// Xray and its proxy; a reload, which brings Xray back from what was kept;
// `xray down`, which closes the proxy.
//
// The page runs as an installed dev-mode IWA (installIwa): the relay this
// rig's other tests use stands in for TCPSocket only, and a proxy for
// ChromeOS needs TCPServerSocket, which only an installed app has.
//
//   bun run build:ssh && node scripts/build-iwa.mjs --test && bun tests/e2e/xray.ts

import { connect, createServer } from "node:net";
import { join } from "node:path";
import { root } from "../support.ts";
import { addInTerminal, clickId, closeSettings, installIwa, loadAt, log, networkShows, screenOf, screenShows, setHidden, settingsNetwork, shotAt, skipWelcome, spaceHere, spaceOn, startRig, STEP, typeIn, watch } from "./harness.ts";

const HOST = "xr";
const RELEASE_MS = 1500;
const shots: string[] = [];

/** A port free on loopback now. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/**
 * A TCP client outside the app, through the app's proxy on `port` (SOCKS5 with
 * no auth, or HTTP CONNECT) to 127.0.0.1:`to`: resolves the first line the far
 * end sends (an sshd's banner).
 */
function throughProxy(kind: "socks5" | "http", port: number, to: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let stage = 0;
    const timer = setTimeout(() => (sock.destroy(), reject(new Error(`${kind} proxy at 127.0.0.1:${port}: no answer`))), STEP);
    const done = (e: Error | null, line?: string) => {
      clearTimeout(timer);
      sock.destroy();
      e ? reject(e) : resolve(line!);
    };
    sock.on("error", (e) => done(e));
    sock.on("connect", () => {
      if (kind === "socks5") sock.write(Buffer.from([5, 1, 0]));
      else sock.write(`CONNECT 127.0.0.1:${to} HTTP/1.1\r\nHost: 127.0.0.1:${to}\r\n\r\n`);
    });
    sock.on("data", (b) => {
      buf = Buffer.concat([buf, b]);
      if (kind === "socks5" && stage === 0 && buf.length >= 2) {
        if (buf[0] !== 5 || buf[1] !== 0) return done(new Error(`SOCKS greeting answered ${[...buf.subarray(0, 2)]}`));
        buf = buf.subarray(2);
        stage = 1;
        sock.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, to >> 8, to & 255]));
      }
      if (kind === "socks5" && stage === 1 && buf.length >= 10) {
        if (buf[1] !== 0) return done(new Error(`SOCKS CONNECT answered ${buf[1]}`));
        buf = buf.subarray(10);
        stage = 2;
      }
      if (kind === "http" && stage === 0) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const status = buf.subarray(0, buf.indexOf("\r\n")).toString();
        if (!/^HTTP\/1\.[01] 200/.test(status)) return done(new Error(`CONNECT answered ${status}`));
        buf = buf.subarray(end + 4);
        stage = 2;
      }
      if (stage === 2) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) done(null, buf.subarray(0, nl).toString().trimEnd());
      }
    });
  });
}

/** Whether nothing takes a connection on 127.0.0.1:`port` (refused). */
const refused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const sock = connect(port, "127.0.0.1");
    sock.on("connect", () => (sock.destroy(), resolve(false)));
    sock.on("error", () => resolve(true));
  });

const rig = await startRig();
const sshPort = Number(rig.sshd.address.split(":")[1]);
const socks = await freePort();
const http = await freePort();
const xs = Bun.spawn([join(root, "dist/testxray"), "-socks", String(socks), "-http", String(http)], { stdin: "pipe", stdout: "pipe", stderr: process.env.XRAY_DEBUG ? "inherit" : "ignore" });
let failed = false;
let dump = async () => {};
let close = async () => {};
const step = (n: number, what: string) => log(`ok ${n}: ${what}`);
try {
  const reader = xs.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("testxray exited before it was ready");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const configs = JSON.parse(text.split("\n")[0]!) as Record<"tls" | "reality" | "vision", unknown>;
  const config = JSON.stringify(configs.reality);
  if (config.includes("'")) throw new Error("the client config has a ' in it: it cannot be typed in single quotes");
  log(`xray: the app's SOCKS on ${socks}, HTTP on ${http}; the sshd at ${rig.sshd.address}`);

  const iwa = await installIwa(rig);
  close = iwa.close;
  const page = await iwa.ctx.newPage();
  const problems: string[] = [];
  watch(page, problems);
  page.on("console", (m) => process.env.XRAY_DEBUG && log(`page: ${m.text().slice(0, 300)}`));
  dump = async () => { for (const v of await page.evaluate(() => [...(Reflect.get(window, "herdrWindow") as any).ws.terminals.keys()])) console.error(`--- ${v}:\n${await screenOf(page, v as string)}`); };
  const url = `${iwa.origin}/?hiddenReleaseMs=${RELEASE_MS}${process.env.XRAY_DEBUG ? "&xrayLog=1" : ""}`;
  await loadAt(page, url);
  log(`xray: the app installed at ${iwa.origin}`);
  await skipWelcome(page, STEP);
  const here = await spaceHere(page);

  // 1. The config written where xray looks, `xray up`: both inbounds listen for ChromeOS too.
  await typeIn(page, here, "xray status\n");
  await screenShows(page, here, "Xray is not running.");
  await typeIn(page, here, `mkdir -p ~/.config/xray && echo '${config}' > ~/.config/xray/config.json && echo written\n`);
  await screenShows(page, here, "written");
  await typeIn(page, here, "clear; xray up\n");
  await screenShows(page, here, "INBOUND", 2 * STEP);
  for (const port of [socks, http]) await screenShows(page, here, `127.0.0.1:${port}   listening`);
  step(1, "xray up from ~/.config/xray/config.json: SOCKS and HTTP listen in the app and for ChromeOS");

  // 2. A program outside the app (as ChromeOS's proxy setting sends them) through both inbounds to the sshd.
  for (const kind of ["socks5", "http"] as const) {
    const banner = await throughProxy(kind, kind === "socks5" ? socks : http, sshPort);
    if (!banner.startsWith("SSH-2.0-")) throw new Error(`through the ${kind} proxy: ${banner}`);
  }
  step(2, "a TCP client outside the app, through the app's SOCKS and HTTP proxies, reached the sshd");

  // 3. A Host whose ProxyCommand is nc to the SOCKS inbound, added with hc machine add: a terminal there.
  const lines = [`Host ${HOST}`, "  HostName 127.0.0.1", `  Port ${sshPort}`, "  User tester", `  ProxyCommand nc -X 5 -x 127.0.0.1:${socks} %h %p`];
  await typeIn(page, here, `clear; ${lines.map((l) => `echo '${l}' >> ~/.ssh/config`).join("; ")}; echo hosted\n`);
  await screenShows(page, here, "hosted");
  await addInTerminal(page, { ...rig.sshd, address: `${HOST}:${sshPort}` });
  const there = await spaceOn(page, HOST);
  await typeIn(page, there, "echo through-xray-$((6*7))\n");
  await screenShows(page, there, "through-xray-42");
  const here1 = await spaceHere(page);
  await typeIn(page, here1, "clear; xray log -n 300\n");
  await screenShows(page, here1, `tunneling request to tcp:127.0.0.1:${sshPort}`);
  step(3, `hc machine add tester@${HOST}:${sshPort} through nc's ProxyCommand, and a terminal there`);

  // 4. Hidden long enough to let go of its machines: Xray and its proxy stay.
  await setHidden(page, true);
  await page.waitForTimeout(RELEASE_MS + 2500);
  const hidden = await throughProxy("socks5", socks, sshPort);
  if (!hidden.startsWith("SSH-2.0-")) throw new Error(`through the proxy, hidden: ${hidden}`);
  await setHidden(page, false);
  const there2 = await spaceOn(page, HOST);
  await typeIn(page, there2, "echo back-$((7*7))\n");
  await screenShows(page, there2, "back-49", 3 * STEP);
  step(4, "hidden and released: the proxy still worked; shown again, the terminal answers");

  // 5. A reload (as an update restarts the app): Xray comes back from what was kept, and so does the proxy.
  await loadAt(page, url);
  const here2 = await spaceHere(page);
  await typeIn(page, here2, "xray status\n");
  await screenShows(page, here2, "from ~/.config/xray/config.json.", 2 * STEP);
  await screenShows(page, here2, `127.0.0.1:${socks}   listening`);
  const reloaded = await throughProxy("socks5", socks, sshPort);
  if (!reloaded.startsWith("SSH-2.0-")) throw new Error(`through the proxy, reloaded: ${reloaded}`);
  const again = await spaceOn(page, HOST);
  await typeIn(page, again, "echo reloaded-$((8*8))\n");
  await screenShows(page, again, "reloaded-64", 3 * STEP);
  step(5, "reloaded: Xray back from ~/.config/xray/config.json, its proxy and the terminal through it too");

  // 6. Settings > Network: Xray running from its file, each inbound with what ChromeOS's proxy setting takes,
  //    its log, no user ID; Stop there is xray down (the proxy's port closed), Start is xray up; Import config.json.
  await settingsNetwork(page, "Xray");
  await networkShows(page, "Running from ~/.config/xray/config.json since");
  await networkShows(page, `socks · 127.0.0.1:${socks} · ChromeOS's proxy: SOCKS host 127.0.0.1, port ${socks}`);
  await networkShows(page, `http · 127.0.0.1:${http} · ChromeOS's proxy: HTTP proxy 127.0.0.1, port ${http}, the same proxy for all protocols`);
  await networkShows(page, "Its last log lines, as xray log:");
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(config)?.[0];
  if (!uuid) throw new Error("the client config has no user ID to look for");
  if ((await page.evaluate(() => document.body.innerText)).includes(uuid)) throw new Error("the config's user ID is on the screen");
  shots.push(await shotAt(page, "st-xr-state", "network-xray"));
  await clickId(page, "st-xr-stop");
  await networkShows(page, "Not running. Start runs ~/.config/xray/config.json, as xray up.");
  for (const end = Date.now() + STEP; !(await refused(socks)); await page.waitForTimeout(200)) {
    if (Date.now() > end) throw new Error("the SOCKS port still takes connections after Stop");
  }
  await clickId(page, "st-xr-start");
  await networkShows(page, `ChromeOS's proxy: SOCKS host 127.0.0.1, port ${socks}`);
  const started = await throughProxy("socks5", socks, sshPort);
  if (!started.startsWith("SSH-2.0-")) throw new Error(`through the proxy after Start: ${started}`);
  // Import config.json from ChromeOS's picker (a stand-in that gives one file): checked, then a confirm, as one is there.
  const picked = `${JSON.stringify(JSON.parse(config), null, 2)}\n`;
  await page.evaluate((text) => {
    Reflect.set(window, "showOpenFilePicker", async () => [{ getFile: async () => new File([text], "client.json", { type: "application/json" }) }]);
  }, picked);
  await clickId(page, "st-xr-import");
  await networkShows(page, "Replace ~/.config/xray/config.json with the file you picked? Xray runs the one it started with until you stop and start it.");
  await clickId(page, "st-xr-import-confirm");
  await networkShows(page, "Imported ~/.config/xray/config.json.");
  const written = await page.evaluate(() => (Reflect.get(window, "herdrHome") as { readTextFile(p: string): Promise<string | null> }).readTextFile("~/.config/xray/config.json"));
  if (written !== picked) throw new Error("config.json is not the file picked");
  await closeSettings(page);
  const here5 = await spaceHere(page);
  await typeIn(page, here5, "clear; xray status\n");
  await screenShows(page, here5, "from ~/.config/xray/config.json.");
  step(6, "Settings > Network: Xray's inbounds with ChromeOS's proxy setting, no user ID shown; Stop and Start are xray down and up; config.json imported after a confirm");

  // 7. xray down: not running, the proxy's port closed; a reload keeps it down.
  const here3 = await spaceHere(page);
  await typeIn(page, here3, "clear; xray down; xray status\n");
  await screenShows(page, here3, "Xray is not running.");
  for (const end = Date.now() + STEP; !(await refused(socks)); await page.waitForTimeout(200)) {
    if (Date.now() > end) throw new Error("the SOCKS port still takes connections after xray down");
  }
  await loadAt(page, url);
  const here4 = await spaceHere(page);
  await typeIn(page, here4, "xray status\n");
  await screenShows(page, here4, "Xray is not running.");
  step(7, "xray down closes the proxy, and a reload keeps it down");

  if (problems.length) throw new Error(`the page reported problems:\n${problems.join("\n")}`);
  log(`xray: PASS (screenshots: ${shots.join(", ")})`);
} catch (e) {
  failed = true;
  console.error(e);
  await dump().catch(() => {});
  log("xray: FAIL");
} finally {
  void xs.stdin.end();
  await xs.exited;
  await close();
  await rig.stop();
}
process.exit(failed ? 1 : 0);
