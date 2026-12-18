// OpenSSH's terminal in the in-app Linux (docs/in-app-linux.md, *Step 5's
// findings*): WASIX's tcgetattr reports a terminal with no special characters
// and no input or output processing, and ssh gives the machine's terminal
// those modes, where Ctrl+C and Ctrl+D then do nothing. /etc/bash.bashrc's
// `ssh` has the machine's shell set sane modes first. A second testsshd runs
// `sh` on a real PTY with the modes the client sent (-pty), as OpenSSH's sshd
// does; the in-app Linux reaches it as sshd.test, which the tests' relay
// sends to 127.0.0.1 (its own 127.0.0.1 is the in-app Linux's). Also checks
// Ctrl+L, which readline cannot do with no terminal description.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/linux-ssh.ts

import { appendFile } from "node:fs/promises";
import { startTestSshd } from "../support.ts";
import { log, openApp, screenOf, screenShows, spaceHere, startRig, STEP, typeIn, watch } from "./harness.ts";

const rig = await startRig();
const box = await startTestSshd(["-sh", "-pty"]);
const problems: string[] = [];
let failed = false;
let dump: () => Promise<string> = async () => "";
const step = (n: number, what: string) => log(`ok   ${n}. ${what}`);
const lines = async (page: Parameters<typeof screenOf>[0], address: string) => (await screenOf(page, address)).split("\n").filter((l) => l.trim());

try {
  const page = await rig.browser.newPage();
  watch(page, problems);
  await openApp(rig, page, rig.sshd.address.split(":")[0]!);
  const here = await spaceHere(page);
  dump = async () => (await lines(page, here)).slice(-15).join("\n");
  // The device key's line, as hc machine add showed it there, authorized on the second testsshd too.
  const line = /ssh-ed25519 [A-Za-z0-9+/=]+ herdr-chromeos/.exec((await screenOf(page, here)).split("\n").map((r) => r.trimEnd()).join(""))?.[0];
  if (!line) throw new Error("the terminal shows no device key line");
  await appendFile(box.authorizedKeys, `${line}\n`);
  const port = box.address.split(":").pop();
  const ssh = `ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/kh -p ${port} tester@sshd.test`;

  // 1. OpenSSH as it is gives the machine's terminal WASIX's modes: no Ctrl+C.
  await typeIn(page, here, `clear; command ${ssh} -t 'stty -a | grep -o "intr = [^;]*"'\n`);
  await screenShows(page, here, "intr = <undef>");
  step(1, "OpenSSH alone: the machine's terminal has intr = <undef> (WASIX's tcgetattr)");

  // 2. bash's ssh: a login there has sane modes; Ctrl+C ends a program, Ctrl+D the login.
  await typeIn(page, here, `clear; ${ssh}\n`);
  await page.keyboard.type("echo remote-$((5*5))\n");
  await screenShows(page, here, "remote-25");
  await page.keyboard.type('stty -a | grep -o "intr = [^;]*"\n');
  await screenShows(page, here, "intr = ^C");
  await page.keyboard.type("sleep 60\n");
  await page.waitForTimeout(1000);
  await page.keyboard.press("Control+c");
  await page.keyboard.type("echo after-$((6*7))\n");
  await screenShows(page, here, "after-42", 5000);
  await page.keyboard.press("Control+d");
  await screenShows(page, here, "Connection to sshd.test closed.");
  await page.keyboard.type("echo local-$((7*7))\n");
  await screenShows(page, here, "local-49");
  step(2, "ssh in bash: intr = ^C there, Ctrl+C ends sleep, Ctrl+D ends the login");

  // 3. -t with a command: sane modes before it.
  await typeIn(page, here, `clear; ${ssh} -t 'stty -a | grep -o "intr = [^;]*" | sed s/^/t3-/'\n`);
  await screenShows(page, here, "t3-intr = ^C");
  step(3, "ssh -t with a command: intr = ^C there");

  // 4. Ctrl+L clears the screen and keeps the line being typed.
  await page.keyboard.type("echo one; echo two\n");
  await screenShows(page, here, "two");
  await page.keyboard.type("echo typed");
  await page.keyboard.press("Control+l");
  const end = Date.now() + STEP;
  for (;;) {
    const shown = await lines(page, here);
    if (shown.length === 1 && shown[0]!.endsWith("$ echo typed")) break;
    if (Date.now() > end) throw new Error(`Ctrl+L left:\n${shown.join("\n")}`);
    await page.waitForTimeout(200);
  }
  step(4, "Ctrl+L: only the prompt and the typed line are left");
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}\n${await dump().catch(() => "")}`);
} finally {
  await box.stop().catch(() => {});
  await rig.stop();
}
for (const p of problems) console.log(`problem: ${p.slice(0, 300)}`);
process.exit(failed || problems.length ? 1 : 0);
