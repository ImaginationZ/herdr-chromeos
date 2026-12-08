// The app's own tailnet device, end to end in Chromium: a whole tailnet on
// loopback (go/cmd/testtailnet: a coordination server, DERP over WebSocket,
// one peer whose port 22 forwards to the rig's sshd, STUN), then as the owner would:
// `tailscale up` in This computer's terminal and the login URL signed in,
// `hc machine add` of the peer by its MagicDNS name, a terminal there, and
// the path to the peer direct (the page's bound UDP), not through DERP; the
// window hidden long enough to let go, shown again; a reload, which brings
// the same device back from IndexedDB with no login; `tailscale down`.
//
// The peer's name resolves nowhere but in the tailnet, so a terminal there
// proves the tailnet carried it.
//
//   bun run build:ssh && node scripts/build-iwa.mjs --test && bun tests/e2e/tailnet.ts

import { join } from "node:path";
import { LAUNCH_ARGS } from "../../scripts/csp-check.mjs";
import { root } from "../support.ts";
import { addInTerminal, clickId, closeSettings, load, log, networkShows, screenOf, screenShows, setHidden, settingsNetwork, shotAt, skipWelcome, spaceHere, spaceOn, startRig, STEP, typeIn, watch } from "./harness.ts";

const PEER = "tailpeer";
const shots: string[] = [];
const RELEASE_MS = 1500;

// The test DERP's certificate is self-signed. Its coordination server is
// plain HTTP on loopback: over TLS, the wasm's Noise WebSocket always goes to
// port 443 (tailscale's controlhttp/client_js.go), where a test cannot listen,
// so the page's policy lets it reach loopback's http: and ws: here only.
// Tailscale's own server is https: and wss: on 443, which the IWA's policy allows.
const rig = await startRig({ args: [...LAUNCH_ARGS, "--ignore-certificate-errors"], connectSrc: "http://127.0.0.1:* ws://127.0.0.1:*" });
const tn = Bun.spawn([join(root, "dist/testtailnet"), "-ssh", rig.sshd.address, "-peer", PEER, ...(process.env.TAILNET_DEBUG ? ["-v"] : [])], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
let failed = false;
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
  log(`tailnet: control ${world.control}, ${world.peer} at ${world.peerIP}`);

  const ctx = await rig.browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await ctx.newPage();
  const problems: string[] = [];
  watch(page, problems);
  page.on("console", (m) => process.env.TAILNET_DEBUG && log(`page: ${m.text().slice(0, 300)}`));
  dump = async () => { for (const v of await page.evaluate(() => [...(Reflect.get(window, "herdrWindow") as any).ws.terminals.keys()])) console.error(`--- ${v}:\n${await screenOf(page, v as string)}`); };
  await load(rig, page, `&hiddenReleaseMs=${RELEASE_MS}${process.env.TAILNET_DEBUG ? "&tailnetLog=1" : ""}`);
  await skipWelcome(page, STEP);
  const here = await spaceHere(page);

  // 1. tailscale up: a URL to sign in at, then Success.
  await typeIn(page, here, "tailscale status\n");
  await screenShows(page, here, "Logged out.");
  await typeIn(page, here, `tailscale up --login-server=${world.control}\n`);
  await screenShows(page, here, "To authenticate, visit:", 3 * STEP);
  let url = "";
  for (const end = Date.now() + STEP; !url; await page.waitForTimeout(200)) {
    const joined = (await screenOf(page, here)).split("\n").map((r) => r.trim()).join("");
    url = /http:\/\/127\.0\.0\.1:\d+\/auth\/[0-9a-f]+/.exec(joined)?.[0] ?? "";
    if (Date.now() > end) throw new Error("no login URL on the screen");
  }
  const signed = await fetch(`${world.control}/test/complete?url=${encodeURIComponent(url)}`);
  if (!signed.ok) throw new Error(`signing in at ${url}: ${signed.status}`);
  await screenShows(page, here, "Success.", 3 * STEP);
  await typeIn(page, here, "tailscale status; tailscale ip -4\n");
  await screenShows(page, here, `${world.peerIP}   ${PEER}`);
  step(1, `tailscale up: signed in at ${url}, and status lists ${PEER}`);

  // 2. hc machine add by the peer's MagicDNS name: the host key asked, the device key authorized there.
  await addInTerminal(page, { ...rig.sshd, address: `${PEER}:22` });
  const there = await spaceOn(page, PEER);
  await typeIn(page, there, "echo over-the-tailnet-$((6*7))\n");
  await screenShows(page, there, "over-the-tailnet-42");
  step(2, `hc machine add tester@${PEER}:22, and a terminal there`);

  // 3. A direct path: the page's bound UDP (the relay's stand-in for Direct Sockets) found the peer
  //    through STUN and disco pings, so tailscale status shows it direct, not through DERP.
  let path = "";
  for (const end = Date.now() + 3 * STEP; ; await page.waitForTimeout(1000)) {
    await typeIn(page, await spaceOn(page, PEER), "true\n"); // traffic, so the peer is active and pinged
    const h = await spaceHere(page);
    await typeIn(page, h, "clear; tailscale status\n");
    await page.waitForTimeout(300);
    const row = (await screenOf(page, h)).split("\n").find((r) => r.includes(PEER)) ?? "";
    path = /active; (direct \S+|relay "[^"]*")/.exec(row)?.[1] ?? "";
    if (path.startsWith("direct 127.0.0.1:")) break;
    if (Date.now() > end) throw new Error(`no direct path to ${PEER}: its row is ${JSON.stringify(row.trim())}`);
  }
  await typeIn(page, await spaceOn(page, PEER), "echo direct-$((5*5))\n");
  await screenShows(page, there, "direct-25");
  step(3, `the peer is reached directly (${path}), not through DERP`);

  // 4. Hidden long enough to let go (the tailnet's node too), then shown: the terminal is live again.
  await setHidden(page, true);
  await page.waitForTimeout(RELEASE_MS + 2500);
  await setHidden(page, false);
  await typeIn(page, there, "echo back-$((7*7))\n");
  await screenShows(page, there, "back-49", 3 * STEP);
  step(4, "hidden and released, shown again: the terminal answers");

  // 5. A reload (as an update restarts the app): the same device, from IndexedDB, with no login.
  await load(rig, page, `&hiddenReleaseMs=${RELEASE_MS}${process.env.TAILNET_DEBUG ? "&tailnetLog=1" : ""}`);
  const again = await spaceOn(page, PEER);
  await typeIn(page, again, "echo reloaded-$((8*8))\n");
  await screenShows(page, again, "reloaded-64", 3 * STEP);
  const here2 = await spaceHere(page);
  await typeIn(page, here2, "tailscale status\n");
  await screenShows(page, here2, `${world.peerIP}   ${PEER}`);
  if ((await screenOf(page, here2)).includes("To authenticate")) throw new Error("asked to sign in again after a reload");
  step(5, "reloaded: the device came back from what was kept, no login");

  // 6. tailscale down: the device is kept but carries nothing; up again needs no login.
  await typeIn(page, here2, `tailscale down; tailscale status; tailscale up; tailscale ip -4\n`);
  await screenShows(page, here2, "Tailscale is stopped.");
  await screenShows(page, here2, "100.64.");
  step(6, "tailscale down stops it; tailscale up brings it back without a login");

  // 7. Settings > Network: the same device, Running, with its name, address and peer; Down there is
  //    tailscale down in the terminal, and Up there brings it back without a login.
  await settingsNetwork(page, "Tailscale");
  await networkShows(page, "This device: Running");
  await networkShows(page, "1 other device, 1 online");
  await networkShows(page, "herdr-chromeos · 100.64.");
  shots.push(await shotAt(page, "st-ts-state", "network-tailscale"));
  await clickId(page, "st-ts-down");
  await networkShows(page, "This device: Stopped");
  await closeSettings(page);
  await typeIn(page, here2, "clear; tailscale status\n");
  await screenShows(page, here2, "Tailscale is stopped.");
  await settingsNetwork(page, "Tailscale");
  await clickId(page, "st-ts-up");
  await networkShows(page, "This device: Running");
  await closeSettings(page);
  await typeIn(page, here2, "clear; tailscale status\n");
  await screenShows(page, here2, `${world.peerIP}   ${PEER}`);
  step(7, "Settings > Network shows the device Running with its peer; its Down and Up are tailscale down and up");

  // 8. Log out there (after a confirm), then Up with the login server: the login link on the page, signed in.
  await settingsNetwork(page, "Tailscale");
  await clickId(page, "st-ts-logout");
  await networkShows(page, "Log out? This device leaves the tailnet");
  await clickId(page, "st-ts-logout-confirm");
  await networkShows(page, "This device: Logged out");
  await page.locator('[data-gk-id="st-ts-server"] input').fill(world.control);
  await clickId(page, "st-ts-up");
  const link = page.locator('[data-gk-id="st-ts-login"]');
  await link.waitFor({ timeout: 3 * STEP });
  const login = (await link.innerText()).trim();
  if (!/^http:\/\/127\.0\.0\.1:\d+\/auth\/[0-9a-f]+$/.test(login)) throw new Error(`the page's login link is ${login}`);
  shots.push(await shotAt(page, "st-ts-login", "network-tailscale-login"));
  const done = await fetch(`${world.control}/test/complete?url=${encodeURIComponent(login)}`);
  if (!done.ok) throw new Error(`signing in at ${login}: ${done.status}`);
  await networkShows(page, "This device: Running", 3 * STEP);
  await closeSettings(page);
  await typeIn(page, here2, "clear; tailscale status\n");
  await screenShows(page, here2, `${world.peerIP}   ${PEER}`);
  step(8, `Settings > Network: Log out after a confirm, then Up with the login server, signed in at the page's link ${login}`);

  // Tailscale's netcheck probes DERP latency at https://<derp host>/derp/probe, without the port (as the
  // Noise WebSocket above): the test DERP is not on 443, so those probes are refused. Tailscale's own
  // DERP servers are on 443.
  const real = problems.filter((p) => p !== "console: Failed to load resource: net::ERR_CONNECTION_REFUSED");
  if (real.length) throw new Error(`the page reported problems:\n${real.join("\n")}`);
  log(`tailnet: PASS (screenshots: ${shots.join(", ")})`);
} catch (e) {
  failed = true;
  console.error(e);
  await dump().catch(() => {});
  log("tailnet: FAIL");
} finally {
  void tn.stdin.end();
  await tn.exited;
  await rig.stop();
}
process.exit(failed ? 1 : 0);
