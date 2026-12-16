// The in-app Linux's helpers (docs/in-app-linux.md, step 4): `hc`, `nc` and
// the components' commands in bash run This computer's shell's, with stdout
// and stderr apart, a piped stdin and its end, the working folder, and
// input read only while the Go side's command waits for it (type-ahead
// stays with bash). The Go side's echo goes to the terminal, not to a
// redirected stdout.
// Nothing the page reports may be a CSP violation or an error.
//
//   node scripts/build-iwa.mjs --test && bun tests/e2e/linux-helpers.ts

import { createServer, type Socket } from "node:net";
import { load, log, startRig, watch } from "./harness.ts";

const rig = await startRig();
const problems: string[] = [];
let failed = false;
const check = (ok: boolean, what: string, detail = "") => {
  log(`${ok ? "ok  " : "FAIL"} ${what}${detail && !ok ? `\n${detail}` : ""}`);
  if (!ok) failed = true;
};

/** A TCP server on 127.0.0.1 (the test relay reaches it), for nc and for a login that hangs. */
async function server(onConn: (c: Socket) => void): Promise<{ port: number; close(): void }> {
  const s = createServer(onConn);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { port: (s.address() as { port: number }).port, close: () => s.close() };
}
// Answers the first bytes and closes: netcat, as OpenBSD's without -N, never ends its side.
const echo = await server((c) => {
  c.on("error", () => {});
  c.once("data", (b) => c.end(`got ${b}`));
});
// Takes a connection and says nothing: an SSH login there waits for the banner.
const held: Socket[] = [];
const silent = await server((c) => {
  held.push(c);
  c.on("error", () => {});
});
// The same, closed after 2 s.
const brief = await server((c) => {
  c.on("error", () => {});
  setTimeout(() => c.destroy(), 2000);
});

try {
  const page = await rig.browser.newPage();
  watch(page, problems);
  await load(rig, page);
  const run = (script: string) => page.evaluate((s) => Reflect.get(globalThis, "herdrLinux").run(s, "/home/herdr-chromeos"), script) as Promise<{ stdout: string; stderr: string; code: number }>;

  // 1. Every helper of this build (the test build has every component).
  const which = await run("for c in hc nc tailscale wg wg-quick xray; do command -v $c || echo missing=$c; done");
  check(!/missing=/.test(which.stdout) && which.stdout.trim().split("\n").length === 6, "every helper is a command", which.stdout);

  // 2. hc's output and status as This computer's shell gives them.
  const hc = await run("hc machine ls; echo status=$?; hc nonsense 2>/dev/null; echo status=$?");
  check(/no machines yet/.test(hc.stdout + hc.stderr) && /status=0\nstatus=2\n/.test(hc.stdout), "hc machine ls and a usage error's status", JSON.stringify(hc));

  // 3. A piped stdin and its end, stdout in a pipe without a terminal's \r.
  const wg = await run('k=$(wg genkey); printf %s "$k" | wc -c; echo "$k" | wg pubkey | wc -c; echo "$k" > /tmp/k');
  check(wg.stdout === "44\n45\n", "wg genkey | wg pubkey: the end of input, and no \\r in a pipe", JSON.stringify(wg));

  // 4. stderr apart from stdout.
  // Through a pipe of bash's: run's own stdout claims to be a terminal (Wasmer's stdio bug,
  // docs/in-app-linux-step1.md), so stderr sent there would get a terminal's \r.
  const errs = await run("echo nonsense | wg pubkey 2>/dev/null; echo status=$?; { echo nonsense | wg pubkey 2>&1 >/dev/null; } | cat");
  check(errs.stdout === "status=1\nwg: Key is not the correct length or format\n", "stderr goes apart from stdout", JSON.stringify(errs));

  // 5. The working folder.
  const cwd = await run("mkdir -p ~/sub && cd ~/sub && wg-quick up ./nope.conf; true");
  check(/`~\/sub\/nope\.conf' does not exist/.test(cwd.stderr), "a relative path is the helper's folder", JSON.stringify(cwd));

  // 6. nc, and OpenSSH's ProxyCommand through it.
  const nc = await run(`printf ping | nc 127.0.0.1 ${echo.port}`);
  check(nc.stdout === "got ping", "nc: stdin out, the reply back", JSON.stringify(nc));
  const sshPort = rig.sshd.address.split(":").pop();
  // Wasmer's ssh is built without asyncify, so it cannot fork (scp can): a ProxyCommand or ProxyJump
  // ends ssh with WASI's ENOEXEC (45) before nc starts. When this fails, that changed upstream.
  const proxied = await run(`ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o 'ProxyCommand=nc %h %p' -p ${sshPort} tester@127.0.0.1 true 2>&1; echo status=$?`);
  check(/^status=45$/m.test(proxied.stdout), "ProxyCommand still ends Wasmer's ssh (45, no fork)", proxied.stdout);

  // 7. On a terminal: a command reading the terminal gets what is typed, with the Go side's echo;
  // one that does not leaves type-ahead to bash; Ctrl+C ends a helper.
  const key = (await run("cat /tmp/k")).stdout.trim();
  const pub = (await run(`echo ${key} | wg pubkey`)).stdout.trim();
  const term = await page.evaluate(
    async ({ key, brief, silent }) => {
      const linux = Reflect.get(globalThis, "herdrLinux");
      const dec = new TextDecoder();
      let screen = "";
      const marks: Record<string, number> = {};
      let p!: { input(b: Uint8Array): void; kill(): void };
      void linux
        .spawn({ argv: ["bash", "-i"], env: { TERM: "xterm-256color", PS1: "lx$ " }, cwd: "/home/herdr-chromeos", cols: 100, rows: 30 }, {
          output: (b: Uint8Array) => (screen += dec.decode(b, { stream: true })),
          exit: () => {},
        })
        .then((started: typeof p) => (p = started));
      const type = (s: string) => p.input(new TextEncoder().encode(s));
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const until = async (re: RegExp, ms = 15_000) => {
        for (let i = 0; i < ms / 50 && !re.test(screen); i++) await sleep(50);
        return re.test(screen);
      };
      await until(/lx\$ /);
      // The Go side reads the terminal: it echoes what is typed and ends the input at Ctrl+D.
      type("wg pubkey > /tmp/p2; echo pub-done\r");
      await sleep(1500);
      type(`${key}\r`);
      await sleep(300);
      type("\x04");
      marks.pub = Number(await until(/pub-done/));
      // A line typed between a program's end and bash's next prompt is lost, with or without a helper
      // (WASIX's terminal or bash): wait for the prompt.
      await until(/pub-done[\s\S]*lx\$ $/);
      // A login that takes 2 s and reads nothing: a line typed meanwhile is bash's, after it.
      const before = screen.length;
      type(`hc machine add tester@127.0.0.1:${brief}; echo add-status=$?\r`);
      await sleep(800);
      type("echo typed-$((40+2))\r");
      marks.typeAhead = Number(await until(/typed-42/, 20_000));
      const addPart = screen.slice(before);
      // A login that never ends, ended by Ctrl+C.
      await until(/lx\$ $/);
      type(`hc machine add tester@127.0.0.1:${silent}; echo int-status=$?\r`);
      await sleep(1500);
      const t0 = performance.now();
      type("\x03");
      marks.interrupted = Number(await until(/int-status=\d+/, 10_000));
      marks.interruptMs = Math.round(performance.now() - t0);
      type("exit\r");
      await sleep(500);
      return { screen, addPart, marks };
    },
    { key, brief: brief.port, silent: silent.port },
  );
  const pubLines = term.screen.split(/\r?\n/);
  const p2 = (await run("cat /tmp/p2")).stdout;
  check(term.marks.pub === 1 && pubLines.some((l) => l.includes(key)) && p2 === `${pub}\n`, "wg pubkey > file read the terminal, echoed there, and wrote only the key", `${term.screen}\nfile: ${JSON.stringify(p2)}`);
  check(term.marks.typeAhead === 1 && /add-status=\d+[\s\S]*typed-42/.test(term.addPart), "type-ahead during a helper stayed with bash", term.addPart);
  check(term.marks.interrupted === 1, `Ctrl+C ended a helper (${term.marks.interruptMs} ms; ${/int-status=(\d+)/.exec(term.screen)?.[1]})`, term.screen.slice(-800));
  await page.evaluate(() => Reflect.get(globalThis, "herdrLinux").close());
} catch (e) {
  failed = true;
  log(`FAIL ${(e as Error).stack ?? e}`);
} finally {
  for (const p of problems) log(`problem: ${p}`);
  if (problems.length) failed = true;
  for (const c of held) c.destroy();
  echo.close();
  silent.close();
  brief.close();
  await rig.stop();
}
log(failed ? "FAILED" : "passed");
process.exit(failed ? 1 : 0);
