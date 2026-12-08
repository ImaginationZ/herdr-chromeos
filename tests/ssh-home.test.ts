// The app's home (app/home.ts), its ~/.ssh/config as ssh reads it
// (app/ssh-config.ts, cases after OpenSSH's readconf.c and ssh_config(5)),
// its ~/.ssh/known_hosts (app/known-hosts.ts), the device key's two files,
// and the pins of 0.3.0 and the core's store moved in.

import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { deviceKey, olderKey } from "../app/device-key.ts";
import { AppHome, CHANGED_OUTSIDE, CONFIG, DEVICE_KEY, DEVICE_KEY_PUB, HOME, OLDER_KEY, OLDER_KEY_PUB, homePath, homeReader, KNOWN_HOSTS, memoryHomeStore } from "../app/home.ts";
import { fingerprint, KnownHosts, knownHostsName, nameOfAddress, PIN_MARK } from "../app/known-hosts.ts";
import { addHost, configHosts, matchHost, parseTarget, resolveTarget, words } from "../app/ssh-config.ts";
import type { HostKeyInfo } from "../src/ssh/ssh.ts";



function homeWith(files: Record<string, string> = {}): AppHome {
  const full: Record<string, string> = {};
  for (const [p, t] of Object.entries(files)) full[homePath(p)!] = t;
  return new AppHome(memoryHomeStore(full));
}

const resolve = (home: AppHome, target: string) => resolveTarget(home, target).then(({ host, port, user }) => ({ host, port, user }));

describe("the home", () => {
  test("paths: ~, ~/…, absolute; nothing outside the home", () => {
    expect(homePath("~")).toBe(HOME);
    expect(homePath("~/.ssh/config")).toBe(CONFIG);
    expect(homePath(`${HOME}/.ssh/./x/../config`)).toBe(CONFIG);
    expect(homePath("/etc/passwd")).toBeUndefined();
    expect(homePath(`${HOME}/../x`)).toBeUndefined();
    expect(homePath("relative")).toBeUndefined();
  });

  test("reads null for a missing file; writes are compare-and-swap, as herdr-app's writeTextFile", async () => {
    const home = homeWith();
    expect(await home.readTextFile("~/.ssh/config")).toBeNull();
    await home.writeTextFile("~/.ssh/config", "Host a\n", null);
    expect(await home.readTextFile(CONFIG)).toBe("Host a\n");
    await expect(home.writeTextFile("~/.ssh/config", "x", null)).rejects.toThrow(CHANGED_OUTSIDE);
    await expect(home.writeTextFile("~/.ssh/config", "x", "stale")).rejects.toThrow(CHANGED_OUTSIDE);
    await home.writeTextFile("~/.ssh/config", "Host b\n", "Host a\n");
    expect(await home.readTextFile("~/.ssh/config")).toBe("Host b\n");
    await expect(home.writeTextFile("~/notes", "x", null)).rejects.toThrow(/under ~\/.ssh only/);
    await expect(home.writeTextFile("/etc/hosts", "x", null)).rejects.toThrow(/under ~\/.ssh only/);
  });

  test("the reader mods get has no way to write", async () => {
    const home = homeWith({ "~/.ssh/config": "Host a\n" });
    const r = homeReader(home);
    expect(Object.keys(r).sort()).toEqual(["home", "readTextFile"]);
    expect(r.home).toBe(HOME);
    expect(await r.readTextFile("~/.ssh/config")).toBe("Host a\n");
    expect(Reflect.get(r, "writeTextFile")).toBeUndefined();
    expect(Object.isFrozen(r)).toBe(true);
  });

  test("the device key's two files are files: the shell writes them, the app's writes do not", async () => {
    const home = homeWith();
    const key = await deviceKey(home);
    expect(await home.readTextFile("~/.ssh/id_ed25519.pub")).toBe(`${key.line}\n`);
    expect(await home.readTextFile("~/.ssh/id_ed25519")).toStartWith("-----BEGIN OPENSSH PRIVATE KEY-----\n");
    await expect(home.writeTextFile(DEVICE_KEY_PUB, "x", null)).rejects.toThrow(/only This computer's shell/);
    await expect(home.writeTextFile(DEVICE_KEY, "x", null)).rejects.toThrow(/only This computer's shell/);
    expect(await home.files()).toEqual([DEVICE_KEY, DEVICE_KEY_PUB]);
    // A second start keeps the key; a person may remove it in the shell, and the next start makes another.
    expect((await deviceKey(home)).line).toBe(key.line);
    await home.shellWrite(DEVICE_KEY, null, await home.readTextFile(DEVICE_KEY));
    expect((await deviceKey(home)).line).not.toBe(key.line);
  });

  test("the older WebCrypto key: a handle with no byte of it, offered until rm forgets it", async () => {
    // An extractable key, only so the test can know its bytes; 0.6.0's was not extractable.
    let pair: CryptoKeyPair | undefined = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const store = { get: async () => pair, put: async () => {}, remove: async () => void (pair = undefined) };
    const older = (await olderKey(store))!;
    const home = new AppHome(memoryHomeStore(), { line: older.line, fingerprint: older.fingerprint, forget: () => store.remove() });
    expect(await home.readTextFile(OLDER_KEY_PUB)).toBe(`${older.line}\n`);
    const text = (await home.readTextFile(OLDER_KEY))!;
    expect(text).toContain("a handle, not a key");
    expect(text).toContain(older.fingerprint);
    expect(text).not.toMatch(/PRIVATE KEY|BEGIN/);
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair!.privateKey));
    const seed = pkcs8.slice(-32);
    const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
    for (const f of [b64(pkcs8), b64(seed), Buffer.from(seed).toString("hex"), b64(seed).slice(0, 16)]) expect(text).not.toContain(f);
    expect(text.match(/[A-Za-z0-9+/=]{44,}/g) ?? []).toEqual([]);
    await expect(home.shellWrite(OLDER_KEY_PUB, "x", null)).rejects.toThrow(/older WebCrypto key/);
    expect(await home.files()).toEqual([OLDER_KEY, OLDER_KEY_PUB]);
    await home.shellWrite(OLDER_KEY, null, text);
    expect(await home.files()).toEqual([]);
    expect(await olderKey(store)).toBeUndefined();
  });
});

describe("ssh_config", () => {
  test("words: quotes, escapes and comments as argv_split", () => {
    expect(words(`a "b c" 'd e' f\\ g # comment`)).toEqual(["a", "b c", "d e", "f g"]);
    expect(words(`"unclosed`)).toBeUndefined();
    expect(words("")).toEqual([]);
  });

  test("targets: [user@]host, ssh://[user@]host[:port], hc's user@host:port, IPv6", () => {
    expect(parseTarget("crosbox")).toEqual({ host: "crosbox" });
    expect(parseTarget("z@crosbox")).toEqual({ user: "z", host: "crosbox" });
    expect(parseTarget("ssh://z@crosbox:2222")).toEqual({ user: "z", host: "crosbox", port: 2222 });
    expect(parseTarget("ssh://crosbox")).toEqual({ host: "crosbox" });
    expect(parseTarget("z@crosbox:2222")).toEqual({ user: "z", host: "crosbox", port: 2222 });
    expect(parseTarget("ssh://z@[::1]:2222")).toEqual({ user: "z", host: "::1", port: 2222 });
    expect(() => parseTarget("-oProxyCommand=x")).toThrow(/not an ssh target/);
    expect(() => parseTarget("ssh://z@h:0")).toThrow(/bad port/);
  });

  test("Host patterns: *, ? and !negation", () => {
    expect(matchHost("devbox", ["devbox"])).toBe(true);
    expect(matchHost("DevBox", ["devbox"])).toBe(true);
    expect(matchHost("dev1.lan", ["dev?.lan"])).toBe(true);
    expect(matchHost("dev10.lan", ["dev?.lan"])).toBe(false);
    expect(matchHost("a.lan", ["*.lan"])).toBe(true);
    expect(matchHost("a.lan", ["*.lan", "!a.lan"])).toBe(false);
    expect(matchHost("b.lan", ["!a.lan", "*.lan"])).toBe(true);
    expect(matchHost("b.lan", ["!a.lan"])).toBe(false); // a negation alone matches nothing
    expect(matchHost("a.b", ["a?b"])).toBe(true); // `.` is not special
  });

  test("first match wins for each keyword; later blocks fill what is unset", async () => {
    const home = homeWith({
      "~/.ssh/config": [
        "# comment",
        "Host devbox",
        "  HostName devbox.lan",
        "  Port 2222",
        "Host dev*",
        "  HostName other.lan",
        "  User zeng",
        "  Port 22",
        "Host *",
        "  User nobody",
        "  ServerAliveInterval 30",
        "",
      ].join("\n"),
    });
    expect(await resolve(home, "devbox")).toEqual({ host: "devbox.lan", port: 2222, user: "zeng" });
    expect(await resolve(home, "dev2")).toEqual({ host: "other.lan", port: 22, user: "zeng" });
    expect(await resolve(home, "elsewhere")).toEqual({ host: "elsewhere", port: 22, user: "nobody" });
  });

  test("the target's own user and port come before the file's", async () => {
    const home = homeWith({ "~/.ssh/config": "Host devbox\n  User zeng\n  Port 2222\n" });
    expect(await resolve(home, "root@devbox")).toEqual({ host: "devbox", port: 2222, user: "root" });
    expect(await resolve(home, "ssh://root@devbox:22")).toEqual({ host: "devbox", port: 22, user: "root" });
  });

  test("lines before the first Host apply to every host and come first", async () => {
    const home = homeWith({ "~/.ssh/config": "User early\nHost devbox\n  User late\n" });
    expect((await resolve(home, "devbox")).user).toBe("early");
  });

  test("Keyword=value, Keyword = value, any case; %h in HostName", async () => {
    const home = homeWith({ "~/.ssh/config": "HOST=devbox\n  hostname = %h.lan\n  USER=zeng\n  port=2200\n" });
    expect(await resolve(home, "devbox")).toEqual({ host: "devbox.lan", port: 2200, user: "zeng" });
  });

  test("unknown keywords are skipped, bad lines warn and are skipped, a Match block is skipped", async () => {
    const home = homeWith({
      "~/.ssh/config": ["Host devbox", "  NoSuchKeyword yes", '  ProxyJump "unclosed', "  Port nope", "  User zeng", "Match host devbox", "  User matched", "Match all", "  Port 2022", ""].join("\n"),
    });
    const r = await resolveTarget(home, "devbox");
    expect([r.user, r.port]).toEqual(["zeng", 2022]);
    expect(r.warnings.length).toBe(3);
    expect(r.warnings.join("\n")).toMatch(/unclosed quote[\s\S]*bad port[\s\S]*Match/);
  });

  test("Include: relative to ~/.ssh, ~ and patterns; in a Host block only when it matches; ends Host at the file's end", async () => {
    const home = homeWith({
      "~/.ssh/config": ["Include config.d/*", "Host devbox", "  Include ~/.ssh/devbox.conf", "Host *", "  User fallback", ""].join("\n"),
      "~/.ssh/config.d/10-a": "Host a\n  HostName a.lan\n  User ua\n",
      "~/.ssh/config.d/20-b": "Host b\n  HostName b.lan\n",
      "~/.ssh/devbox.conf": "Port 2222\nUser zeng\n",
      "~/.ssh/other.conf": "User never\n",
    });
    expect(await resolve(home, "a")).toEqual({ host: "a.lan", port: 22, user: "ua" });
    expect(await resolve(home, "b")).toEqual({ host: "b.lan", port: 22, user: "fallback" });
    expect(await resolve(home, "devbox")).toEqual({ host: "devbox", port: 2222, user: "zeng" });
    expect(await resolve(home, "x")).toEqual({ host: "x", port: 22, user: "fallback" });
  });

  test("an Include inside a block that does not match applies nothing, Host lines in it included", async () => {
    const home = homeWith({
      "~/.ssh/config": "Host nomatch\n  Include inner\nHost *\n  User outer\n",
      "~/.ssh/inner": "Host *\n  User inner\n",
    });
    expect((await resolve(home, "x")).user).toBe("outer");
  });

  test("ProxyCommand: nc to a loopback proxy is taken, none is none, any other form is an error", async () => {
    const home = homeWith({
      "~/.ssh/config": [
        "Host socks",
        "  ProxyCommand nc -X 5 -x 127.0.0.1:10808 %h %p",
        "Host http",
        "  ProxyCommand=nc -x localhost:8080 -X connect %h %p",
        "Host bare",
        "  ProxyCommand nc -X 5 -x 127.0.0.1 %h %p",
        "Host direct",
        "  ProxyCommand none",
        "Host tailnet",
        "  ProxyCommand tailscale nc %h %p",
        "Host jump",
        "  ProxyCommand ssh -W %h:%p bastion",
        "Host lan",
        "  ProxyCommand nc -X 5 -x 192.168.1.2:1080 %h %p",
        "Host *",
        "  User zeng",
        "  ProxyCommand nc -X 5 -x 127.0.0.1:1 %h %p",
        "",
      ].join("\n"),
    });
    expect((await resolveTarget(home, "socks")).proxy).toEqual({ kind: "socks5", port: 10808 });
    expect((await resolveTarget(home, "http")).proxy).toEqual({ kind: "http", port: 8080 });
    expect((await resolveTarget(home, "bare")).proxy).toEqual({ kind: "socks5", port: 1080 });
    expect((await resolveTarget(home, "direct")).proxy).toBeUndefined();
    // As before: the app's tailnet device routes a tailnet host with no ProxyCommand.
    expect((await resolveTarget(home, "tailnet")).proxy).toBeUndefined();
    await expect(resolveTarget(home, "jump")).rejects.toThrow(/~\/\.ssh\/config:12: ProxyCommand ssh -W %h:%p bastion: the app's SSH runs no program/);
    await expect(resolveTarget(home, "lan")).rejects.toThrow(/ProxyCommand nc -X 5 -x 192\.168\.1\.2:1080 %h %p/);
    // The first value wins, as for every keyword.
    expect((await resolveTarget(home, "other")).proxy).toEqual({ kind: "socks5", port: 1 });
  });

  test("Includes stop 16 deep", async () => {
    const home = homeWith({ "~/.ssh/config": "Include loop\nUser zeng\n", "~/.ssh/loop": "Include loop\n" });
    const r = await resolveTarget(home, "x");
    expect(r.user).toBe("zeng");
    expect(r.warnings.some((w) => /16 deep/.test(w))).toBe(true);
  });

  test("no user anywhere is an error; so is an IdentityFile other than the device key", async () => {
    await expect(resolveTarget(homeWith(), "devbox")).rejects.toThrow(/no user for devbox/);
    const home = homeWith({
      "~/.ssh/config": "Host ok\n  User z\n  IdentityFile ~/.ssh/id_ed25519\nHost ok2\n  User z\n  IdentityFile %d/.ssh/id_ed25519\nHost bad\n  User z\n  IdentityFile ~/.ssh/id_rsa\n",
    });
    expect((await resolveTarget(home, "ok")).identityFiles).toEqual([DEVICE_KEY]);
    expect((await resolveTarget(home, "ok2")).identityFiles).toEqual([DEVICE_KEY]);
    await expect(resolveTarget(home, "bad")).rejects.toThrow(/IdentityFile ~\/.ssh\/id_rsa: the app's SSH signs only with this app's key/);
  });

  test("the named Hosts, as Add machine lists them, with Includes", async () => {
    const home = homeWith({ "~/.ssh/config": "Host a a2 *.lan\n  HostName a.lan\n  User z\nInclude more\nHost !x *\n", "~/.ssh/more": "Host b\n" });
    expect(await configHosts(home)).toEqual([
      { alias: "a", aliases: ["a2"], hostname: "a.lan", user: "z" },
      { alias: "b", aliases: [], hostname: null, user: null },
    ]);
  });
});

describe("a Host for a typed target", () => {
  test("named as hc names the machine, then reached by that alias", async () => {
    const home = homeWith();
    expect(await addHost(home, { user: "zeng", host: "crosbox.lan", port: 22 })).toBe("crosbox");
    expect(await home.readTextFile(CONFIG)).toBe("Host crosbox\n  HostName crosbox.lan\n  User zeng\n");
    expect(await resolve(home, "crosbox")).toEqual({ host: "crosbox.lan", port: 22, user: "zeng" });
    expect(await addHost(home, { user: "zeng", host: "10.0.0.5", port: 2222 })).toBe("10.0.0.5");
    expect(await resolve(home, "10.0.0.5")).toEqual({ host: "10.0.0.5", port: 2222, user: "zeng" });
  });

  test("the same target again: the same Host, nothing written", async () => {
    const home = homeWith();
    await addHost(home, { user: "zeng", host: "crosbox.lan", port: 22 });
    const before = await home.readTextFile(CONFIG);
    expect(await addHost(home, { user: "zeng", host: "crosbox.lan", port: 22 })).toBe("crosbox");
    expect(await home.readTextFile(CONFIG)).toBe(before);
  });

  test("an existing Host that reaches something else is kept, and the new one gets -2", async () => {
    const config = "# mine\nHost crosbox\n  HostName 192.168.1.9\n  User other\n";
    const home = homeWith({ "~/.ssh/config": config });
    expect(await addHost(home, { user: "zeng", host: "crosbox.lan", port: 22 })).toBe("crosbox-2");
    const text = (await home.readTextFile(CONFIG))!;
    expect(text.startsWith(config)).toBe(true);
    expect(await resolve(home, "crosbox")).toEqual({ host: "192.168.1.9", port: 22, user: "other" });
    expect(await resolve(home, "crosbox-2")).toEqual({ host: "crosbox.lan", port: 22, user: "zeng" });
  });

  test("a name the core has for another machine is not used", async () => {
    const home = homeWith();
    expect(await addHost(home, { user: "zeng", host: "crosbox.lan", port: 22 }, (n) => n === "crosbox")).toBe("crosbox-2");
  });

  test("a Host * before the end: the block goes first, so its values win", async () => {
    const home = homeWith({ "~/.ssh/config": "Host *\n  User everyone\n  Port 2200\n" });
    expect(await addHost(home, { user: "zeng", host: "crosbox.lan", port: 22 })).toBe("crosbox");
    expect((await home.readTextFile(CONFIG))!.startsWith("Host crosbox\n")).toBe(true);
    expect(await resolve(home, "crosbox")).toEqual({ host: "crosbox.lan", port: 22, user: "zeng" });
    expect(await resolve(home, "other")).toEqual({ host: "other", port: 2200, user: "everyone" });
  });

  test("a typed host that is itself an alias: the new Host reaches what the alias reached", async () => {
    const home = homeWith({ "~/.ssh/config": "Host box\n  HostName box.example\n" });
    expect(await addHost(home, { user: "zeng", host: "box", port: 2222 })).toBe("box-2");
    expect(await resolve(home, "box-2")).toEqual({ host: "box.example", port: 2222, user: "zeng" });
  });
});

const keyA = new Uint8Array([0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32, ...new Array(32).fill(1)]);
const keyB = new Uint8Array([0, 0, 0, 11, ...new TextEncoder().encode("ssh-ed25519"), 0, 0, 0, 32, ...new Array(32).fill(2)]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
async function info(key: Uint8Array): Promise<HostKeyInfo> {
  return { address: "x", type: "ssh-ed25519", fingerprint: await fingerprint(key), key };
}

describe("known_hosts", () => {
  test("names: the host on port 22, [host]:port otherwise, lowercased", () => {
    expect(knownHostsName("DevBox.lan", 22)).toBe("devbox.lan");
    expect(knownHostsName("127.0.0.1", 2222)).toBe("[127.0.0.1]:2222");
    expect(knownHostsName("::1", 2222)).toBe("[::1]:2222");
    expect(nameOfAddress("devbox:22")).toBe("devbox");
    expect(nameOfAddress("[::1]:2222")).toBe("[::1]:2222");
    expect(nameOfAddress("junk")).toBeUndefined();
  });

  test("unknown, then written as ssh writes it, then known; another key for the name is changed", async () => {
    const home = homeWith();
    const kh = new KnownHosts(home);
    const a = await info(keyA);
    expect(await kh.check("[127.0.0.1]:2222", a)).toEqual({ status: "unknown" });
    await kh.add("[127.0.0.1]:2222", a);
    expect(await home.readTextFile(KNOWN_HOSTS)).toBe(`[127.0.0.1]:2222 ssh-ed25519 ${b64(keyA)}\n`);
    expect(await kh.check("[127.0.0.1]:2222", a)).toEqual({ status: "known" });
    expect(await kh.check("127.0.0.1", a)).toEqual({ status: "unknown" }); // another port is another name
    expect(await kh.check("[127.0.0.1]:2222", await info(keyB))).toEqual({ status: "changed", known: { type: "ssh-ed25519", fingerprint: a.fingerprint } });
  });

  test("reads OpenSSH's lines: lists, patterns, negation, hashed names, comments, markers", async () => {
    const salt = Buffer.from("0123456789abcdefghij");
    const hash = createHmac("sha1", salt).update("hashed.lan").digest("base64");
    const home = homeWith({
      "~/.ssh/known_hosts": [
        "# a comment",
        `devbox,devbox.lan,10.0.0.5 ssh-ed25519 ${b64(keyA)} zeng@laptop`,
        `*.wild,!no.wild ssh-ed25519 ${b64(keyA)}`,
        `|1|${salt.toString("base64")}|${hash} ssh-ed25519 ${b64(keyA)}`,
        `@cert-authority *.lan ssh-ed25519 ${b64(keyB)}`,
        `@revoked revoked.lan ssh-ed25519 ${b64(keyB)}`,
        "malformed-line",
        "",
      ].join("\n"),
    });
    const kh = new KnownHosts(home);
    const a = await info(keyA);
    for (const name of ["devbox", "devbox.lan", "10.0.0.5", "x.wild", "hashed.lan"]) expect((await kh.check(name, a)).status).toBe("known");
    expect((await kh.check("no.wild", a)).status).toBe("unknown");
    expect((await kh.check("other.lan", await info(keyB))).status).toBe("unknown"); // a CA line is no host key
    expect((await kh.check("revoked.lan", await info(keyB))).status).toBe("revoked");
  });

  test("the pins from before move in as pin lines; the pinned key passes and becomes its full line", async () => {
    const home = homeWith({ "~/.ssh/known_hosts": `devbox ssh-ed25519 ${b64(keyA)}\n` });
    const kh = new KnownHosts(home);
    const a = await info(keyA);
    const moved = await kh.migrate({
      "127.0.0.1:2222": { type: "ssh-ed25519", fingerprint: a.fingerprint },
      "crosbox:22": { type: "ssh-ed25519", fingerprint: a.fingerprint },
      "[::1]:2200": { type: "ssh-ed25519", fingerprint: "SHA256:v6" },
      "devbox:22": { type: "ssh-ed25519", fingerprint: "SHA256:already-known" },
    });
    expect(moved).toBe(3);
    const text = (await home.readTextFile(KNOWN_HOSTS))!;
    expect(text).toContain(`${PIN_MARK} [127.0.0.1]:2222 ssh-ed25519 ${a.fingerprint}\n`);
    expect(text).toContain(`${PIN_MARK} crosbox ssh-ed25519 ${a.fingerprint}\n`);
    expect(text).toContain(`${PIN_MARK} [::1]:2200 ssh-ed25519 SHA256:v6\n`);
    expect(text).not.toContain("already-known");
    // Every pin line is a comment to OpenSSH.
    for (const l of text.split("\n")) if (l.includes("herdr-chromeos")) expect(l.startsWith("#")).toBe(true);
    expect(await kh.migrate({ "crosbox:22": { type: "ssh-ed25519", fingerprint: a.fingerprint } })).toBe(0);

    expect(await kh.check("[127.0.0.1]:2222", await info(keyB))).toEqual({ status: "changed", known: { type: "ssh-ed25519", fingerprint: a.fingerprint } });
    expect(await kh.check("[127.0.0.1]:2222", a)).toEqual({ status: "known" });
    const after = (await home.readTextFile(KNOWN_HOSTS))!;
    expect(after).toContain(`[127.0.0.1]:2222 ssh-ed25519 ${b64(keyA)}\n`);
    expect(after).not.toContain(`${PIN_MARK} [127.0.0.1]:2222`);
    expect(after).toContain(`${PIN_MARK} crosbox`);
    expect(await kh.check("[127.0.0.1]:2222", a)).toEqual({ status: "known" });
  });
});
