// This computer's shell (go/shell in the SSH module's WebAssembly) in a
// terminal of the in-app core, as the app wires it (app/shell-host.ts,
// app/machine.ts), against testsshd machines: hc's logins typed in the
// terminal (a password, a code, a refused key), the shared login the
// machine's lines then ride, and ssh with a pty.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import { memoryStorage, startCore, type InAppCore } from "../src/core/index.ts";
import { deviceKey, type KeyStore } from "../app/device-key.ts";
import { AppHome, HOME, memoryHomeStore } from "../app/home.ts";
import { KnownHosts } from "../app/known-hosts.ts";
import { SshLines } from "../app/machine.ts";
import { shellHost, shellSpawn } from "../app/shell-host.ts";
import { resolveTarget } from "../app/ssh-config.ts";
import { loadWasm, nodeCarrier, startTestSshd, within, type Fixture } from "./support.ts";

const STEP = 20_000;
const PROMPT = "\x1b[0m $ ";

function memoryKeys(): KeyStore {
  let pair: CryptoKeyPair | undefined;
  return { get: async () => pair, put: async (p) => void (pair = p) };
}

/** A terminal of This computer, attached: what it printed, and typing. */
class Term {
  out = "";
  #seen = 0;
  constructor(readonly stream: Awaited<ReturnType<HcConnection["attach"]>>) {
    stream.onData((b) => (this.out += new TextDecoder().decode(b)));
  }
  type(text: string): void {
    this.stream.write(text);
  }
  /** Waits for `text` after what the last wait saw; returns the output between. */
  async wait(text: string, ms = STEP): Promise<string> {
    const end = Date.now() + ms;
    for (;;) {
      const i = this.out.indexOf(text, this.#seen);
      if (i >= 0) {
        const got = this.out.slice(this.#seen, i + text.length);
        this.#seen = i + text.length;
        return got;
      }
      if (Date.now() > end) throw new Error(`${JSON.stringify(text)} not printed within ${ms} ms; the terminal shows:\n${this.out.slice(this.#seen)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  /** Types a line and waits for the next prompt. */
  async run(line: string): Promise<string> {
    this.type(`${line}\r`);
    return this.wait(PROMPT);
  }
}

describe("This computer's shell", () => {
  let withPassword: Fixture;
  let withCode: Fixture;
  let keyOnly: Fixture;
  let core: InAppCore;
  let lines: SshLines;
  let home: AppHome;
  let device: Awaited<ReturnType<typeof deviceKey>>;
  let hc: HcConnection;
  let t: Term;
  const dials: string[] = [];

  beforeAll(async () => {
    await loadWasm();
    [withPassword, withCode, keyOnly] = await Promise.all([
      startTestSshd(["-sh", "-password", "s3cret"]),
      startTestSshd(["-sh", "-code", "424242"]),
      startTestSshd(["-sh"]),
    ]);
    device = await deviceKey(memoryKeys());
    home = new AppHome(memoryHomeStore(), device);
    const knownHosts = new KnownHosts(home);
    const openCarrier = (host: string, port: number) => (dials.push(`${host}:${port}`), nodeCarrier(host, port));
    lines = new SshLines({ signer: device, hostKeys: knownHosts, resolve: (target) => resolveTarget(home, target), openCarrier });
    let inApp: InAppCore | undefined;
    const host = shellHost({ core: () => inApp!, lines, home, knownHosts, device, openCarrier });
    core = await startCore({ storage: memoryStorage(), openLink: lines.openLink, name: "herdr-chromeos", log: () => {}, spawn: shellSpawn(() => host), shell: ["sh"], home: HOME });
    inApp = core;
    hc = await within(HcConnection.open(core.connect()), STEP, "hello");
    const made = await hc.call("terminal.run", { size: { cols: 120, rows: 40 } });
    t = new Term(await hc.attach({ terminal: made.address, cols: 120, rows: 40 }));
    await t.wait("This computer's shell in Herdr for ChromeOS. Type help for its commands.");
    await t.wait(PROMPT);
  }, 60_000);

  afterAll(async () => {
    hc?.close();
    await core?.stop();
    lines?.release();
    await Promise.all([withPassword, withCode, keyOnly].map((f) => f?.stop()));
  });

  test("help, the device key, and files of the app's home", async () => {
    const help = await t.run("help");
    for (const c of ["ssh", "hc", "ssh-copy-id", "ssh-keygen", "cat", "ls", "edit", "clear", "exit"]) expect(help).toContain(c);
    expect(await t.run("ssh-keygen -lf ~/.ssh/id_ed25519.pub")).toContain(`256 ${device.fingerprint} herdr-chromeos (ED25519)`);
    expect(await t.run("cat ~/.ssh/id_ed25519.pub")).toContain(device.line);
    await t.run("printf 'Host *\\n  ServerAliveInterval 30\\n' > ~/.ssh/config");
    expect(await home.readTextFile("~/.ssh/config")).toBe("Host *\n  ServerAliveInterval 30\n");
    expect(await t.run("ls ~/.ssh")).toContain("config");
    expect(await t.run("echo $HC_TERMINAL_ID")).toContain("t1");
    expect(await t.run("claude")).toContain("claude: command not found");
  });

  test("hc machine add with a password: the host key and the password asked here, then the lines ride that login", async () => {
    t.type(`hc machine add tester@${withPassword.address} --name pw\r`);
    await t.wait("Are you sure you want to continue connecting (yes/no/[fingerprint])? ");
    t.type("yes\r");
    await t.wait("Warning: Permanently added");
    await t.wait("tester@127.0.0.1's password: ");
    const dialsBefore = dials.length;
    t.type("s3cret\r");
    const added = await t.wait(PROMPT);
    expect(added).toMatch(/added pw: \S+ answers, hc \d/);
    expect(added).not.toContain("[y/N]"); // as OpenSSH: nothing offered after a typed login
    expect(await home.readTextFile("~/.ssh/known_hosts")).toContain("ssh-ed25519");
    // The machine does not take the device key: only the login typed here can carry its line.
    for (const end = Date.now() + STEP; ; await new Promise((r) => setTimeout(r, 50))) {
      const pw = (await hc.call("machine.list", {})).machines.find((m: any) => m.name === "pw");
      if (pw.state === "connected") break;
      if (Date.now() > end) throw new Error(`pw is ${pw.state}`);
    }
    expect(dials.length).toBe(dialsBefore);
    expect(await t.run("hc machine ls")).toMatch(/pw\s+connected/);
    // A space's terminal there runs over it too.
    const there = await hc.call("terminal.run", { on: "pw", argv: ["sh", "-c", "echo over-the-login"], wait: true, timeout: 20 });
    expect(there.output).toContain("over-the-login");
    expect(dials.length).toBe(dialsBefore);
  }, 60_000);

  test("ssh with a pty, resolved through ~/.ssh/config, its window size following the terminal's", async () => {
    const alias = (await hc.call("machine.list", {})).machines.find((m: any) => m.name === "pw").target;
    t.type(`ssh ${alias}\r`);
    await t.wait("password: ");
    t.type("s3cret\r");
    await t.wait("testsshd$ ");
    t.type("hello\r");
    await t.wait("you said hello");
    t.stream.resize(100, 30);
    await new Promise((r) => setTimeout(r, 200));
    t.type("size\r");
    await t.wait("100x30");
    t.type("exit\r");
    await t.wait(`Connection to 127.0.0.1 closed.`);
    await t.wait(PROMPT);
  }, 60_000);

  test("hc machine login with a password, when the line needs one again", async () => {
    // The window hidden for long lets every connection go; pw takes no device key, so its line needs a login.
    lines.release();
    lines.resume();
    for (const end = Date.now() + STEP; ; await new Promise((r) => setTimeout(r, 50))) {
      const pw = (await hc.call("machine.list", {})).machines.find((m: any) => m.name === "pw");
      if (pw.state === "needs_login") break;
      if (Date.now() > end) throw new Error(`pw is ${pw.state}`);
    }
    expect(await t.run("hc machine ls")).toMatch(/needs login[^:]*: hc machine login pw/);
    t.type("hc machine login pw\r");
    await t.wait("tester@127.0.0.1's password: ");
    const dialsBefore = dials.length;
    t.type("s3cret\r");
    expect(await t.wait(PROMPT)).toContain("logged in to pw: connected");
    expect(dials.length).toBe(dialsBefore);
  }, 60_000);

  test("hc machine add with a code, then ssh-copy-id adds the device key there", async () => {
    t.type(`hc machine add tester@${withCode.address} --name code\r`);
    await t.wait("(yes/no/[fingerprint])? ");
    t.type("yes\r");
    await t.wait("testsshd asks for a code.");
    await t.wait("Verification code: ");
    t.type("424242\r");
    expect(await t.wait(PROMPT)).toContain("added code:");
    t.type(`ssh-copy-id tester@${withCode.address}\r`);
    await t.wait('ssh-copy-id: INFO: Source of key(s) to be installed: "');
    await t.wait("Verification code: ");
    t.type("424242\r");
    expect(await t.wait(PROMPT)).toContain("Number of key(s) added: 1");
    expect(await t.run(`ssh-copy-id tester@${withCode.address}`)).toContain("All keys were skipped because they already exist on the remote system.");
    // The line let go (the window hidden for long): it comes back with the device key now, asking nothing.
    lines.release();
    lines.resume();
    // As the test above: wait for the line to come back before asking (under load the release's close is still the last word).
    for (const end = Date.now() + STEP; ; await new Promise((r) => setTimeout(r, 50))) {
      const code = (await hc.call("machine.list", {})).machines.find((m: any) => m.name === "code");
      if (code.state === "connected") break;
      if (Date.now() > end) throw new Error(`code is ${code.state}`);
    }
    expect(await t.run("hc machine login code")).toContain("logged in to code: connected");
  }, 60_000);

  test("a machine that refuses the device key, with no password: ssh's words and the key's line", async () => {
    t.type(`hc machine add tester@${keyOnly.address} --name refuses\r`);
    await t.wait("(yes/no/[fingerprint])? ");
    t.type("yes\r");
    const out = await t.wait(PROMPT);
    expect(out).toContain(`Permission denied (publickey)`);
    expect(out).toContain("add this line to ~/.ssh/authorized_keys there:");
    expect(out).toContain(device.line);
    expect(out).toContain("error: logging in to");
    expect((await hc.call("machine.list", {})).machines.map((m: any) => m.name)).not.toContain("refuses");
    expect(await t.run("hc machine login nosuch")).toContain('error: unknown machine "nosuch"');
  }, 60_000);

  test("exit ends the terminal as a program ends", async () => {
    const closed = new Promise<any>((r) => t.stream.onClose((c: any) => r(c)));
    // As bash's: exit with no status gives the last command's (the failed login above: 1).
    t.type("exit\r");
    await closed;
    expect(await hc.call("terminal.get", { terminal: "t1" })).toMatchObject({ state: "finished", exit_code: 1, reason: "exited" });
  });
});
