// The in-app Linux's home and /tmp (docs/in-app-linux.md, step 3): the
// app's home is mounted at /home/herdr-chromeos, so what the app wrote
// (the device key) is there for bash and what bash writes is there for the
// app, text and bytes alike, after a reload too; a reload in the middle of a
// write keeps the last whole file; folders, renames and removal work; /tmp
// is shared by programs; OpenSSH logs in with the device key from the home,
// whose file reads as rwxrwxrwx.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/linux-home.ts

import { appendFileSync } from "node:fs";
import type { Page } from "playwright";
import { load, log, startRig, watch } from "./harness.ts";

const rig = await startRig();
const problems: string[] = [];
let failed = false;
const check = (ok: boolean, what: string, detail = "") => {
  log(`${ok ? "ok  " : "FAIL"} ${what}${detail && !ok ? `\n${detail}` : ""}`);
  if (!ok) failed = true;
};
const run = (page: Page, script: string) => page.evaluate((s) => Reflect.get(globalThis, "herdrLinux").run(s), script) as Promise<{ stdout: string; stderr: string; code: number }>;
const appFile = (page: Page, path: string) => page.evaluate((p) => Reflect.get(globalThis, "herdrHome").readTextFile(p), path) as Promise<string | null>;

try {
  const page = await rig.browser.newPage();
  watch(page, problems);
  await load(rig, page);

  // 1. What the app wrote, bash reads.
  const pub = await appFile(page, "~/.ssh/id_ed25519.pub");
  const seen = await run(page, "cd && pwd && ls -la .ssh && cat .ssh/id_ed25519.pub");
  check(seen.code === 0 && seen.stdout.includes(pub ?? "(none)"), "the device key's .pub, as the app wrote it", JSON.stringify(seen));
  check(/rwxrwxrwx .* id_ed25519\n/.test(seen.stdout), "a file reads as rwxrwxrwx (no modes)", seen.stdout);

  // 2. What bash writes, the app reads; bytes stay bytes.
  const wrote = await run(
    page,
    [
      "set -e; cd",
      "mkdir -p d/e && printf 'hello\\n' > d/e/f",
      "head -c 300000 /dev/urandom > bin.dat",
      "echo '{\"n\":1}' > state.tmp && mv state.tmp state.json",
      "md5sum bin.dat d/e/f state.json > sums",
      "mkdir m && touch m/a && mv m n && ls n && rm -r n && mkdir empty",
      "ls -1a",
    ].join("\n"),
  );
  check(wrote.code === 0, "bash wrote files, folders, a rename and a removal", JSON.stringify(wrote));
  check((await appFile(page, "~/d/e/f")) === "hello\n", "the app reads a file bash wrote");
  check((await appFile(page, "~/state.json")) === '{"n":1}\n', "a file moved into place");
  check(/^empty$/m.test(wrote.stdout) && !/^n$/m.test(wrote.stdout), "an empty folder stays, a removed one goes", wrote.stdout);

  // 3. /tmp: one program writes, another reads.
  await run(page, "echo shared > /tmp/x");
  const tmp = await run(page, "cat /tmp/x");
  check(tmp.stdout === "shared\n", "/tmp is shared by programs", JSON.stringify(tmp));

  // 4. After a reload, everything is there.
  await page.evaluate(() => Reflect.get(globalThis, "herdrLinux").close());
  await load(rig, page);
  const after = await run(page, "cd && md5sum -c sums && ls -d empty");
  check(after.code === 0, "after a reload, every file matches its checksum", JSON.stringify(after));

  // 5. A reload in the middle of a write keeps the last whole version.
  const t0 = Date.now();
  const pass = await run(page, "cd && head -c 2000000 /dev/zero > loop && wc -c < loop");
  const passMs = Date.now() - t0;
  log(`one 2 MB pass: ${passMs} ms`);
  await page.evaluate(() => {
    const linux = Reflect.get(globalThis, "herdrLinux");
    void linux.spawn(
      { argv: ["bash", "-c", "cd; while :; do head -c 1000000 /dev/zero > loop; head -c 2000000 /dev/zero > loop; done"], env: {}, cwd: "/home/herdr-chromeos", cols: 80, rows: 24 },
      { output: () => {}, exit: () => {} },
    );
  });
  await page.waitForTimeout(Math.max(3 * passMs, 2000));
  await load(rig, page);
  const loop = await run(page, "cd && wc -c < loop");
  check(pass.stdout.trim() === "2000000", "a 2 MB file written", JSON.stringify(pass));
  check(["1000000", "2000000"].includes(loop.stdout.trim()), "after a reload mid-write: a whole earlier version", JSON.stringify(loop));

  // 6. OpenSSH with the device key from the home: testsshd lets it in. A second in-app Linux sends
  //    sshd.test to testsshd (step 2's test says why), over a copy of the home.
  appendFileSync(rig.sshd.authorizedKeys, `${pub}`);
  const port = rig.sshd.address.split(":").pop();
  const keyText = await appFile(page, "~/.ssh/id_ed25519");
  const ssh = await page.evaluate(
    async ({ port, keyText, pub }) => {
      const app = Reflect.get(globalThis, "herdrLinux");
      const open = Reflect.get(globalThis, "herdrOpenCarrier");
      const files = new Map<string, unknown>([
        ["/home/herdr-chromeos/.ssh/id_ed25519", { data: keyText, mtime: Date.now() }],
        ["/home/herdr-chromeos/.ssh/id_ed25519.pub", { data: pub, mtime: Date.now() }],
      ]);
      const homeStore = {
        get: async (p: string) => (files.get(p) as { data: string } | undefined)?.data,
        paths: async () => [...files.keys()],
        swap: async () => false,
        entry: async (p: string) => files.get(p),
        apply: async (changes: Array<[string, unknown]>) => changes.forEach(([p, e]) => (e === undefined ? files.delete(p) : files.set(p, e))),
      };
      const linux = new app.constructor({ home: "/home/herdr-chromeos", user: "herdr-chromeos", homeStore, openCarrier: (h: string, p: number) => open(h === "sshd.test" ? "127.0.0.1" : h, p) });
      try {
        // testsshd answers any command with an isolated hc (tests/support.ts): a login is its exit status 0.
        const r = await linux.run(`cd && ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -p ${port} tester@sshd.test true </dev/null 2>&1; echo status=$?`);
        return { ...r, knownHosts: (files.get("/home/herdr-chromeos/.ssh/known_hosts") as { data: string } | undefined)?.data ?? "" };
      } finally {
        linux.close();
      }
    },
    { port, keyText, pub },
  );
  check(/status=0/.test(ssh.stdout) && !/denied/i.test(ssh.stdout), "ssh logged in with the device key from the home", ssh.stdout);
  check(new RegExp(`^\\[sshd\\.test\\]:${port} `, "m").test(ssh.knownHosts), "ssh wrote ~/.ssh/known_hosts into the home", ssh.knownHosts);
} catch (e) {
  failed = true;
  log(`FAIL ${(e as Error).stack ?? e}`);
} finally {
  for (const p of problems) log(`problem: ${p}`);
  if (problems.length) failed = true;
  await rig.stop();
}
log(failed ? "FAILED" : "passed");
process.exit(failed ? 1 : 0);
