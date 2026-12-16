// The in-app Linux in the app (docs/in-app-linux.md, step 2): its worker
// starts in the test build under the IWA's policy, every agreed program
// runs, a program on a terminal takes input and ends, OpenSSH's connection
// goes through the app's carrier (here the test relay), and the worker is
// gone 30 s after its last program ended. Nothing the page reports may be a
// CSP violation or an error.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/linux.ts

import { load, log, startRig, STEP, watch } from "./harness.ts";

const rig = await startRig();
const problems: string[] = [];
let failed = false;
const check = (ok: boolean, what: string, detail = "") => {
  log(`${ok ? "ok  " : "FAIL"} ${what}${detail && !ok ? `\n${detail}` : ""}`);
  if (!ok) failed = true;
};

try {
  const page = await rig.browser.newPage();
  watch(page, problems);
  await load(rig, page);

  // 1. Start, and every program.
  const t0 = performance.now();
  const versions = await page.evaluate(async () => {
    const linux = Reflect.get(globalThis, "herdrLinux");
    return linux.run(
      [
        "echo bash=$BASH_VERSION",
        "ls --version | head -1",
        "for c in cat cp mv rm mkdir; do command -v $c >/dev/null && echo has=$c; done",
        "grep --version | head -1",
        "sed --version | head -1",
        "less --version | head -1",
        "nano --version | head -1",
        "git --version",
        "ssh -V 2>&1",
        "command -v scp ssh-keygen ssh-copy-id",
        "echo home=$HOME user=$USER pwd=$PWD",
      ].join("; "),
      "/",
    );
  });
  const startMs = Math.round(performance.now() - t0);
  const out = versions.stdout;
  log(`started and ran in ${startMs} ms (the worker's own start: ${await page.evaluate(() => Reflect.get(globalThis, "herdrLinux").startMs)} ms)`);
  check(versions.code === 0, "the programs ran", JSON.stringify(versions));
  for (const want of [/bash=\S+/, /uutils coreutils/, /has=cat/, /has=mkdir/, /grep \(GNU grep\) 3\.12/, /sed \(GNU sed\) 4\.9/, /less 685/, /GNU nano.* 8\.7\.1/, /git version 2\.52\.0/, /OpenSSH_9\.9p2/, /scp\n.*ssh-keygen\n.*ssh-copy-id/, /home=\/home\/herdr-chromeos user=herdr-chromeos/]) {
    check(want.test(out), `output has ${want}`, out);
  }

  // 2. git works locally. --no-pager: with no terminal, git still sees one (Wasmer's stdio bug,
  // docs/in-app-linux-step1.md) and would wait in less.
  const git = await page.evaluate(() =>
    Reflect.get(globalThis, "herdrLinux").run(
      "set -e; mkdir -p /tmp/r && cd /tmp/r && git init -q -b main && echo hi > f && git add f && " +
        "GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git -c user.name=t -c user.email=t@t.invalid commit -q -m one && git --no-pager log --format=%H",
    ),
  );
  check(git.code === 0 && /^[0-9a-f]{40}$/m.test(git.stdout), "git init, add, commit", JSON.stringify(git));

  // 3. OpenSSH through the app's carrier: testsshd answers, and refuses a key it does not know. The
  // SDK keeps 127.0.0.1 inside the in-app Linux, and the relay goes only there: a second in-app Linux
  // whose carrier opener sends the name sshd.test to testsshd stands in for a machine with a name.
  const port = rig.sshd.address.split(":").pop();
  const ssh = await page.evaluate(async (p) => {
    const app = Reflect.get(globalThis, "herdrLinux");
    const open = Reflect.get(globalThis, "herdrOpenCarrier");
    const opened: string[] = [];
    const files = new Map<string, unknown>();
    const homeStore = {
      get: async (p: string) => files.get(p) as string | undefined,
      paths: async () => [...files.keys()],
      swap: async () => false,
      entry: async (p: string) => files.get(p),
      apply: async (changes: Array<[string, unknown]>) => changes.forEach(([p, e]) => (e === undefined ? files.delete(p) : files.set(p, e))),
    };
    const linux = new app.constructor({
      home: "/home/herdr-chromeos",
      user: "herdr-chromeos",
      homeStore,
      openCarrier: (host: string, port: number) => (opened.push(`${host}:${port}`), open(host === "sshd.test" ? "127.0.0.1" : host, port)),
    });
    try {
      const r = await linux.run(`ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/tmp/kh -p ${p} tester@sshd.test true 2>&1; echo status=$?; cat /tmp/kh`);
      return { ...r, opened };
    } finally {
      linux.close();
    }
  }, port);
  check(/Permission denied \(publickey/.test(ssh.stdout), "ssh reached testsshd through the app's carrier", ssh.stdout);
  check(ssh.opened.join() === `sshd.test:${port}`, "the carrier was asked for the name, not an address", ssh.opened.join());
  check(new RegExp(`^\\[sshd\\.test\\]:${port} ssh-ed25519 `, "m").test(ssh.stdout), "ssh wrote testsshd's host key under its name", ssh.stdout);

  // 4. A program on a terminal: bash -i, input, its size, exit.
  const term = await page.evaluate(async () => {
    const linux = Reflect.get(globalThis, "herdrLinux");
    const dec = new TextDecoder();
    let screen = "";
    let status = -1;
    const exited = new Promise<void>((resolve) => {
      void linux
        .spawn({ argv: ["bash", "-i"], env: { TERM: "xterm-256color", PS1: "lx$ " }, cwd: "/", cols: 91, rows: 23 }, {
          output: (b: Uint8Array) => (screen += dec.decode(b, { stream: true })),
          exit: (s: number) => ((status = s), resolve()),
        })
        .then(async (p: { input(b: Uint8Array): void }) => {
          const type = (s: string) => p.input(new TextEncoder().encode(s));
          const until = async (re: RegExp) => {
            for (let i = 0; i < 200 && !re.test(screen); i++) await new Promise((r) => setTimeout(r, 50));
          };
          await until(/lx\$ /);
          type("echo $((6*7)) $COLUMNS\r");
          await until(/42 91/);
          type("exit 3\r");
        });
    });
    await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
    return { screen, status };
  });
  check(/42 91/.test(term.screen), "bash on a terminal answered with the terminal's width", term.screen);
  check(term.status === 3, "bash's exit status reached the page", String(term.status));

  // 5. Gone 30 s after the last program.
  check(await page.evaluate(() => Reflect.get(globalThis, "herdrLinux").running), "still running right after");
  await page.waitForFunction(() => !Reflect.get(globalThis, "herdrLinux").running, undefined, { timeout: 30_000 + STEP });
  log("closed after its last program");
  const again = await page.evaluate(() => Reflect.get(globalThis, "herdrLinux").run("echo again"));
  check(again.stdout === "again\n", "starts again after closing", JSON.stringify(again));
  await page.evaluate(() => Reflect.get(globalThis, "herdrLinux").close());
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
