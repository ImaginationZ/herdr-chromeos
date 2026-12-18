// The app's WireGuard tunnels, end to end in Chromium: a WireGuard peer on
// loopback (go/cmd/testwireguard: wireguard-go with its own netstack at
// 10.9.0.1, its port 22 forwarded to the rig's sshd, a DNS server on its
// port 53), then as the owner would on a laptop: a key made with `wg genkey`
// in This computer's terminal, its public half given to the peer,
// ~/.config/wireguard/wg0.conf written, `wg-quick up wg0`, `hc machine add`
// of the peer's tunnel address, a terminal there, a login by a name only
// the tunnel's DNS knows; the window hidden long enough to let go, shown again;
// a reload, which brings the tunnel back; `wg-quick down wg0`.
//
// The relay reaches only loopback, and the tunnel's addresses are not
// loopback's, so a terminal there proves the tunnel carried it. The test
// build's UDP goes through the relay (`&udp=1`), as Direct Sockets'
// UDPSocket would carry it in the IWA.
//
//   bun run build:ssh && node scripts/build-iwa.mjs --test && bun tests/e2e/wireguard.ts

import { createPrivateKey, createPublicKey } from "node:crypto";
import { join } from "node:path";
import type { Page } from "playwright";
import { root } from "../support.ts";
import { addInTerminal, clickId, closeSettings, load, log, networkShows, savedCore, screenOf, screenShows, setHidden, settingsNetwork, shotAt, skipWelcome, spaceHere, spaceOn, startRig, STEP, typeIn, watch } from "./harness.ts";

const RELEASE_MS = 1500;
const CONF = "~/.config/wireguard/wg0.conf";
const shots: string[] = [];
/** A file of the app's home, as the test build gives it (app/boot.ts herdrHome). */
const homeText = (page: Page, path: string) =>
  page.evaluate((p) => (Reflect.get(window, "herdrHome") as { readTextFile(p: string): Promise<string | null> }).readTextFile(p), path);

const rig = await startRig();
const wg = Bun.spawn([join(root, "dist/testwireguard"), "-ssh", rig.sshd.address, "-name", "wgpeer.wg.test"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
let failed = false;
let dump = async () => {};
const step = (n: number, what: string) => log(`ok ${n}: ${what}`);
const reader = wg.stdout.getReader();
let out = "";
async function line(): Promise<string> {
  while (!out.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("testwireguard exited");
    out += new TextDecoder().decode(value);
  }
  const at = out.indexOf("\n");
  const first = out.slice(0, at);
  out = out.slice(at + 1);
  return first;
}
const query = `&hiddenReleaseMs=${RELEASE_MS}${process.env.WIREGUARD_DEBUG ? "&wireguardLog=1" : ""}`;
try {
  const world = JSON.parse(await line()) as { endpoint: string; publicKey: string; address: string; name: string };
  log(`wireguard: peer ${world.address} at ${world.endpoint}, ${world.name}`);

  const ctx = await rig.browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await ctx.newPage();
  const problems: string[] = [];
  watch(page, problems);
  page.on("console", (m) => process.env.WIREGUARD_DEBUG && log(`page: ${m.text().slice(0, 300)}`));
  dump = async () => { for (const v of await page.evaluate(() => [...(Reflect.get(window, "herdrWindow") as any).ws.terminals.keys()])) console.error(`--- ${v}:\n${await screenOf(page, v as string)}`); };
  await load(rig, page, query);
  await skipWelcome(page, STEP);
  let here = await spaceHere(page);

  // 1. A key made in the app, its public half for the peer; the file wg-quick reads; up.
  await typeIn(page, here, "mkdir -p ~/.config/wireguard; wg genkey > ~/.config/wireguard/wg0.key; echo pub=$(wg pubkey < ~/.config/wireguard/wg0.key)\n");
  let pub = "";
  for (const end = Date.now() + STEP; !pub; await page.waitForTimeout(200)) {
    pub = /^pub=([A-Za-z0-9+/]{43}=)$/m.exec(await screenOf(page, here))?.[1] ?? "";
    if (Date.now() > end) throw new Error("no public key on the screen");
  }
  wg.stdin.write(`${pub}\n`);
  await wg.stdin.flush();
  if ((await line()) !== "ready") throw new Error("testwireguard did not take the key");
  await typeIn(
    page,
    here,
    `printf '[Interface]\\nPrivateKey = %s\\nAddress = 10.9.0.2/32\\nDNS = ${world.address}, wg.test\\n\\n[Peer]\\nPublicKey = ${world.publicKey}\\nEndpoint = ${world.endpoint}\\nAllowedIPs = 10.9.0.0/24\\nPersistentKeepalive = 25\\n' "$(cat ~/.config/wireguard/wg0.key)" > ${CONF}; wg-quick up wg0\n`,
  );
  await screenShows(page, here, "[#] wg0 up: address 10.9.0.2/32");
  await screenShows(page, here, "[#] the app's ssh to 10.9.0.0/24 goes through wg0");
  step(1, `wg genkey, ${CONF}, wg-quick up wg0`);

  // 2. hc machine add by the tunnel address: the host key asked, the device key authorized there.
  await addInTerminal(page, { ...rig.sshd, address: `${world.address}:22` });
  const machine = (await savedCore(page)).machines.find((m) => m.target.includes(world.address))?.name;
  if (!machine) throw new Error(`no machine for ${world.address}: ${JSON.stringify((await savedCore(page)).machines)}`);
  const there = await spaceOn(page, machine);
  await typeIn(page, there, "echo over-wireguard-$((6*7))\n");
  await screenShows(page, there, "over-wireguard-42");
  here = await spaceHere(page);
  await typeIn(page, here, "clear; wg show\n");
  await screenShows(page, here, `peer: ${world.publicKey}`);
  await screenShows(page, here, "latest handshake: ");
  await screenShows(page, here, "transfer: ");
  if ((await screenOf(page, here)).includes(`PrivateKey`)) throw new Error("wg show printed the config");
  step(2, `hc machine add tester@${world.address}:22 (${machine}), a terminal there; wg show has the handshake`);

  // 3. A name only the tunnel's DNS knows, through its search domain: ssh logs in there, and hc finds
  //    the same core it added by the address (the peer forwards both to one sshd).
  const short = world.name.split(".")[0]!;
  await typeIn(page, here, `clear; hc machine add tester@${short}:22\n`);
  await screenShows(page, here, "(yes/no/[fingerprint])?");
  await page.keyboard.type("yes\n");
  await screenShows(page, here, `${short} answers as ${machine}'s core`);
  step(3, `hc machine add tester@${short}:22: resolved by the tunnel's DNS, logged in through the tunnel`);

  // 4. Hidden long enough to let go (the tunnel's sockets too), then shown: the terminal is live again.
  await setHidden(page, true);
  await page.waitForTimeout(RELEASE_MS + 2500);
  await setHidden(page, false);
  await spaceOn(page, machine);
  await typeIn(page, there, "echo back-$((7*7))\n");
  await screenShows(page, there, "back-49", 3 * STEP);
  step(4, "hidden and released, shown again: the terminal answers");

  // 5. A reload (as an update restarts the app): the tunnel comes back from what was kept.
  await load(rig, page, query);
  const again = await spaceOn(page, machine);
  await typeIn(page, again, "echo reloaded-$((8*8))\n");
  await screenShows(page, again, "reloaded-64", 3 * STEP);
  const here2 = await spaceHere(page);
  await typeIn(page, here2, "clear; echo up:$(wg show interfaces)\n");
  await screenShows(page, here2, "up:wg0");
  step(5, "reloaded: wg0 came back up, the machine's terminal answers through it");

  // 6. Settings > Network: wg0 up, as wg show has it; its toggle is wg-quick down and up.
  await settingsNetwork(page, "WireGuard");
  await networkShows(page, `10.9.0.2/32 · peer ${world.endpoint} · AllowedIPs 10.9.0.0/24 · latest handshake `);
  shots.push(await shotAt(page, "st-wg-wg0", "network-wireguard"));
  await clickId(page, "st-wg-toggle-wg0");
  await networkShows(page, "Down · ~/.config/wireguard/wg0.conf");
  await closeSettings(page);
  await typeIn(page, here2, "clear; echo up:$(wg show interfaces).\n");
  await screenShows(page, here2, "up:.");
  await settingsNetwork(page, "WireGuard");
  await clickId(page, "st-wg-toggle-wg0");
  await networkShows(page, `peer ${world.endpoint}`);
  await closeSettings(page);
  await typeIn(page, here2, "clear; echo up:$(wg show interfaces).\n");
  await screenShows(page, here2, "up:wg0.");
  const again2 = await spaceOn(page, machine);
  await typeIn(page, again2, "echo toggled-$((5*5))\n");
  await screenShows(page, again2, "toggled-25", 3 * STEP);

  // New key pair: the public key on the page is the one of the private key now in wg1.conf, which the page never shows.
  await settingsNetwork(page, "WireGuard");
  await page.locator('[data-gk-id="st-wg-key-name"] input').fill("wg1");
  await clickId(page, "st-wg-key");
  await networkShows(page, "Written to ~/.config/wireguard/wg1.conf. The public key, for the peer:");
  const shownKey = (await page.locator('[data-gk-id="st-wg-pub-key"]').innerText()).trim();
  const wg1 = (await homeText(page, "~/.config/wireguard/wg1.conf")) ?? "";
  const priv = /^PrivateKey = (\S+)$/m.exec(wg1)?.[1] ?? "";
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(priv, "base64")]);
  const derived = (createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
  if (!priv || derived !== shownKey) throw new Error(`the page's public key ${shownKey} is not wg1.conf's private key's (${derived})`);
  if ((await page.evaluate(() => document.body.innerText)).includes(priv)) throw new Error("the private key is on the screen");
  // Import a .conf from ChromeOS's picker (a stand-in that gives one file): written to ~/.config/wireguard as it is.
  const wg2 = (await homeText(page, CONF))!.replace("10.9.0.2/32", "10.9.0.3/32");
  await page.evaluate((text) => {
    Reflect.set(window, "showOpenFilePicker", async () => [{ getFile: async () => new File([text], "wg2.conf", { type: "text/plain" }) }]);
  }, wg2);
  await clickId(page, "st-wg-import");
  await networkShows(page, "Imported ~/.config/wireguard/wg2.conf.");
  await networkShows(page, "Down · ~/.config/wireguard/wg2.conf");
  if ((await homeText(page, "~/.config/wireguard/wg2.conf")) !== wg2) throw new Error("wg2.conf is not the file picked");
  shots.push(await shotAt(page, "st-wg-pub", "network-wireguard-key"));
  await closeSettings(page);
  if ((await spaceHere(page)) !== here2) throw new Error("This computer's terminal changed");
  step(6, "Settings > Network: wg0's status and toggle (wg-quick down and up), a key pair for wg1.conf with only its public key shown, wg2.conf imported");

  // 7. wg-quick down: the tunnel's address is out of reach again, and stays down after a reload.
  await typeIn(page, here2, `clear; wg-quick down wg0; ssh tester@${world.address} echo still-$((9*9)); echo status=$?\n`);
  await screenShows(page, here2, "[#] wg0 down");
  // ssh exits 255; Wasmer reports any status above 78 as 79.
  await screenShows(page, here2, "status=79");
  if ((await screenOf(page, here2)).includes("still-81")) throw new Error("reached the tunnel's address with the tunnel down");
  await load(rig, page, query);
  const here3 = await spaceHere(page);
  await typeIn(page, here3, "clear; echo up:$(wg show interfaces).\n");
  await screenShows(page, here3, "up:.");
  step(7, "wg-quick down: no route there, and not back after a reload");

  // The machine's lines retry while the tunnel is down: refused by the relay, which reaches loopback only.
  // Step 7's ssh in the in-app Linux is refused the same way, and the SDK logs each refused connection.
  const real = problems.filter((p) => !/Failed to load resource|WebSocket connection to .* failed|\[wasmer-wisp\] connectTcp failed/.test(p));
  if (real.length) throw new Error(`the page reported problems:\n${real.join("\n")}`);
  log(`wireguard: PASS (screenshots: ${shots.join(", ")})`);
} catch (e) {
  failed = true;
  console.error(e);
  await dump().catch(() => {});
  log("wireguard: FAIL");
} finally {
  void wg.stdin.end();
  await wg.exited;
  await rig.stop();
}
process.exit(failed ? 1 : 0);
