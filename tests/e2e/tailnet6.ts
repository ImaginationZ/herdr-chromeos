// The app's tailnet device over IPv6, end to end in an installed IWA (Direct
// Sockets' real UDPSocket, not the relay's stand-in): a network of its own
// (a user and network namespace: `unshare -rn`, no root) with one interface
// that has IPv4 and IPv6 (a ULA, as global as a test can make it), where
// IPv4 UDP goes nowhere but STUN, as on a Wi-Fi whose router does not
// hairpin (the Pixelbook Go's apartment, 2026-12-10: x870elite and x1nano,
// Tailscale on Linux, went direct over IPv6 there; the app stayed on DERP).
// Then `tailscale up`, `hc machine add` of the peer by its MagicDNS name, and
// the path to it direct over IPv6, not through DERP.
//
//   bun run build:ssh && node scripts/build-iwa.mjs --test && bun tests/e2e/tailnet6.ts
//
// TAILNET_DEBUG=1 logs tailscale's lines, the page's and the peer's.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { root } from "../support.ts";
import { addInTerminal, installIwa, loadAt, log, screenOf, screenShows, skipWelcome, spaceHere, spaceOn, startRig, STEP, typeIn, watch } from "./harness.ts";

const PEER = "tailpeer6";
const STUN_PORT = 3478;
const V6 = "fd00:77::1"; // the interface's IPv6; STUN and the DERP node's IPv6 too

// Into the namespace first: this file runs again there.
if (!process.env.TAILNET6_NS) {
  const setup = [
    "set -e",
    "ip link set lo up",
    "ip link add lan0 type dummy",
    "ip link set lan0 up",
    "ip addr add 10.77.0.1/24 dev lan0",
    `ip addr add ${V6}/64 dev lan0 nodad`,
    "ip route add default dev lan0",
    "ip -6 route add default dev lan0",
    // No hairpin: IPv4 UDP only to and from STUN on loopback.
    "nft add table inet t",
    'nft add chain inet t out "{ type filter hook output priority 0; }"',
    `nft add rule inet t out ip protocol udp udp dport != ${STUN_PORT} udp sport != ${STUN_PORT} drop`,
    `exec "$0" "$@"`,
  ].join("; ");
  const r = spawnSync("unshare", ["-rn", "sh", "-c", setup, process.execPath, ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, TAILNET6_NS: "1" } });
  process.exit(r.status ?? 1);
}

const debug = !!process.env.TAILNET_DEBUG;
// An installed IWA connects to https: and wss: only, whatever the server's headers say: the coordination
// server is TLS on 443 here (the namespace's root may listen there), self-signed as the test DERP.
const rig = await startRig({ args: [...LAUNCH_ARGS, "--ignore-certificate-errors"] });
const tn = Bun.spawn([join(root, "dist/testtailnet"), "-ssh", rig.sshd.address, "-peer", PEER, "-stun6", V6, "-stun-port", String(STUN_PORT), "-control-tls", "127.0.0.1:443", ...(debug ? ["-v"] : [])], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
let failed = false;
let close = async () => {};
let dump = async () => {};
const step = (n: number, what: string) => log(`ok ${n}: ${what}`);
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
  log(`tailnet6: control ${world.control}, ${world.peer} at ${world.peerIP}`);

  const iwa = await installIwa(rig, [...LAUNCH_ARGS, "--ignore-certificate-errors"]);
  close = iwa.close;
  const page = await iwa.ctx.newPage();
  const problems: string[] = [];
  watch(page, problems);
  page.on("console", (m) => debug && log(`page: ${m.text().slice(0, 400)}`));
  dump = async () => { for (const v of await page.evaluate(() => [...(Reflect.get(window, "herdrWindow") as any).ws.terminals.keys()])) console.error(`--- ${v}:\n${await screenOf(page, v as string)}`); };
  await loadAt(page, `${iwa.origin}/?${debug ? "tailnetLog=1" : ""}`);
  await skipWelcome(page, STEP);
  const here = await spaceHere(page);

  // 1. tailscale up, signed in (status first, as tests/e2e/tailnet.ts: the device has started).
  await typeIn(page, here, "tailscale status\n");
  await screenShows(page, here, "Logged out.");
  await typeIn(page, here, `tailscale up --login-server=${world.control}\n`);
  await screenShows(page, here, "To authenticate, visit:", 3 * STEP);
  let url = "";
  for (const end = Date.now() + STEP; !url; await page.waitForTimeout(200)) {
    const joined = (await screenOf(page, here)).split("\n").map((r) => r.trim()).join("");
    url = /https:\/\/127\.0\.0\.1\/auth\/[0-9a-f]+/.exec(joined)?.[0] ?? "";
    if (Date.now() > end) throw new Error("no login URL on the screen");
  }
  const signed = await fetch(`${world.control}/test/complete?url=${encodeURIComponent(url)}`, { tls: { rejectUnauthorized: false } } as RequestInit);
  if (!signed.ok) throw new Error(`signing in at ${url}: ${signed.status}`);
  await screenShows(page, here, "Success.", 3 * STEP);
  step(1, "tailscale up, signed in");

  // 2. The peer by its MagicDNS name, a terminal there.
  await addInTerminal(page, { ...rig.sshd, address: `${PEER}:22` });
  const there = await spaceOn(page, PEER);
  await typeIn(page, there, "echo over-the-tailnet-$((6*7))\n");
  await screenShows(page, there, "over-the-tailnet-42");
  step(2, `hc machine add tester@${PEER}:22, and a terminal there`);

  // 3. The path direct over IPv6: IPv4 has none here but STUN.
  let path = "";
  for (const end = Date.now() + 4 * STEP; ; await page.waitForTimeout(1000)) {
    await typeIn(page, await spaceOn(page, PEER), "true\n");
    const h = await spaceHere(page);
    await typeIn(page, h, "clear; tailscale status\n");
    await page.waitForTimeout(300);
    const row = (await screenOf(page, h)).split("\n").find((r) => r.includes(PEER)) ?? "";
    path = /active; (direct \S+|relay "[^"]*")/.exec(row)?.[1] ?? "";
    if (path.startsWith("direct [")) break;
    if (Date.now() > end) throw new Error(`no direct IPv6 path to ${PEER}: its row is ${JSON.stringify(row.trim())}`);
  }
  step(3, `the peer is reached directly over IPv6 (${path}), not through DERP`);

  // 4. tailscale ping says the same path; tailscale netcheck finds IPv6 through the page's own sockets.
  const h4 = await spaceHere(page);
  await typeIn(page, h4, `clear; tailscale ping -c 5 ${PEER}; echo ping-exit-$?\n`);
  await screenShows(page, h4, "ping-exit-", 2 * STEP);
  const pinged = await screenOf(page, h4);
  if (!/pong from tailpeer6 \(100\.64\.0\.1\) via \[fd00:77:[0-9a-f:]*\]:\d+ in \d+ms/.test(pinged) || !pinged.includes("ping-exit-0"))
    throw new Error(`tailscale ping did not answer directly over IPv6:\n${pinged}`);
  await typeIn(page, h4, "clear; tailscale netcheck\n");
  await screenShows(page, h4, "Nearest DERP:", 2 * STEP);
  const report = await screenOf(page, h4);
  if (!/IPv6: yes, \[fd00:77::1\]:\d+/.test(report) || !report.includes("UDP: true")) throw new Error(`tailscale netcheck:\n${report}`);
  step(4, "tailscale ping answers directly over IPv6, and tailscale netcheck finds IPv6");

  const real = problems.filter((p) => p !== "console: Failed to load resource: net::ERR_CONNECTION_REFUSED");
  if (real.length) throw new Error(`the page reported problems:\n${real.join("\n")}`);
  log("tailnet6: PASS");
} catch (e) {
  failed = true;
  console.error(e);
  await dump().catch(() => {});
  log("tailnet6: FAIL");
} finally {
  void tn.stdin.end();
  await tn.exited;
  await close();
  await rig.stop();
}
process.exit(failed ? 1 : 0);
