// Settings > Network's side in the app (app/network.ts, deviation 17): the
// words it shows, the file it writes for a new key pair, and the components
// a build has. The page itself runs in tests/herdr/e2e.test.ts over
// stand-ins, and over the real components in tests/e2e.

import { describe, expect, test } from "bun:test";
import { AppHome, memoryHomeStore } from "../../app/home.ts";
import { chromeosProxy, duration, handshake, networkIn, redact, shown, validName, withPrivateKey } from "../../app/network.ts";

describe("what the page shows", () => {
  test("a handshake as wg show says it, and paths as the shell shows them", () => {
    expect(duration(65)).toBe("1 minute, 5 seconds");
    expect(duration(3600 * 25 + 1)).toBe("1 day, 1 hour, 1 second");
    expect(handshake(0, 1_000_000)).toBeNull();
    expect(handshake(1_000_000, 1_000_400)).toBe("Now");
    expect(handshake(1_000_000, 1_120_000)).toBe("2 minutes ago");
    expect(shown("/home/herdr-chromeos/.config/xray/config.json")).toBe("~/.config/xray/config.json");
    expect(shown("/etc/x")).toBe("/etc/x");
  });

  test("ChromeOS's proxy setting for SOCKS and HTTP inbounds that listen for it, none for others", () => {
    expect(chromeosProxy({ protocol: "socks", address: "127.0.0.1:10808", listener: "listening" })).toBe("SOCKS host 127.0.0.1, port 10808");
    expect(chromeosProxy({ protocol: "http", address: "127.0.0.1:3128", listener: "listening" })).toBe("HTTP proxy 127.0.0.1, port 3128, the same proxy for all protocols");
    expect(chromeosProxy({ protocol: "socks", address: "127.0.0.1:10808", listener: "address in use" })).toBeNull();
    expect(chromeosProxy({ protocol: "dokodemo-door", address: "127.0.0.1:53", listener: "listening" })).toBeNull();
    expect(chromeosProxy({ protocol: "socks", address: "", listener: "" })).toBeNull();
  });

  test("Xray's log lines lose user IDs and emails", () => {
    expect(redact("accepted tcp:a:1 [in -> out] email: someone@host.invalid")).toBe("accepted tcp:a:1 [in -> out] email: (hidden)");
    expect(redact("user 0F1E2D3C-4b5a-6978-8796-a5b4c3d2e1f0 in")).toBe("user (id hidden) in");
    expect(redact("from someone@host.invalid")).toBe("from (email hidden)");
    expect(redact("dialing TCP to tcp:127.0.0.1:22")).toBe("dialing TCP to tcp:127.0.0.1:22");
  });

  test("interface names as wg-quick takes them", () => {
    for (const ok of ["wg0", "a.b-c_d=e+f", "x".repeat(15)]) expect(validName(ok)).toBe(true);
    for (const bad of ["", "x".repeat(16), "a b", "a/b", "wg0!"]) expect(validName(bad)).toBe(false);
  });
});

describe("a new key pair's file", () => {
  test("a new file: the private key, and the rest for the person to fill in, commented out", () => {
    const t = withPrivateKey(null, "KEY=");
    expect(t.split("\n").slice(0, 2)).toEqual(["[Interface]", "PrivateKey = KEY="]);
    expect(t).toContain("[Peer]\n# PublicKey = ");
    expect(withPrivateKey("  \n", "KEY=")).toBe(t);
  });

  test("a file with a key: only [Interface]'s PrivateKey line changes", () => {
    const before = "# mine\n[Interface]\nAddress = 10.0.0.2/32\nprivatekey=OLD # old\n\n[Peer]\nPublicKey = PEER\n";
    expect(withPrivateKey(before, "NEW=")).toBe("# mine\n[Interface]\nAddress = 10.0.0.2/32\nPrivateKey = NEW=\n\n[Peer]\nPublicKey = PEER\n");
  });

  test("a file without one gets it under [Interface], or a new [Interface] at the top", () => {
    expect(withPrivateKey("[Interface]\nAddress = 10.0.0.2/32\n", "K=")).toBe("[Interface]\nPrivateKey = K=\nAddress = 10.0.0.2/32\n");
    expect(withPrivateKey("[Peer]\nPublicKey = P\n", "K=")).toBe("[Interface]\nPrivateKey = K=\n\n[Peer]\nPublicKey = P\n");
  });
});

describe("the components a build has", () => {
  const home = () => new AppHome(memoryHomeStore());
  const options = { pickFile: async () => null, open: () => {} };

  test("none: no component, nothing to read, every action refused (the base variant has no Network page)", async () => {
    const n = networkIn({ ...options, home: home(), modules: {} });
    expect(n.components).toEqual([]);
    expect(await n.status()).toEqual({});
    await expect(n.run("wireguard", "up", { name: "wg0" })).rejects.toThrow("No wireguard up in this app.");
  });

  test("WireGuard alone: its group only; a key pair writes the file and gives back only the public key", async () => {
    const h = home();
    const wireguard = {
      status: async () => [],
      up: async () => ({ warnings: [] }),
      down: async () => {},
      parse: async () => ({ warnings: [] }),
      genkey: async () => ({ privateKey: "PRIVATE=", publicKey: "PUBLIC=" }),
    };
    const n = networkIn({ ...options, home: h, modules: { wireguard } });
    expect(n.components).toEqual(["wireguard"]);
    const r = await n.run("wireguard", "new-key", { name: "wg9" });
    expect(r).toEqual({ name: "wg9", file: "~/.config/wireguard/wg9.conf", exists: false, publicKey: "PUBLIC=" });
    expect(JSON.stringify(r)).not.toContain("PRIVATE");
    expect(await h.readTextFile("~/.config/wireguard/wg9.conf")).toContain("PrivateKey = PRIVATE=");
    // A file with a key: nothing written until the person says to replace it.
    expect(await n.run("wireguard", "new-key", { name: "wg9" })).toEqual({ name: "wg9", file: "~/.config/wireguard/wg9.conf", exists: true, publicKey: null });
    const s = (await n.status()) as { wireguard: { tunnels: { name: string; up: boolean }[] } };
    expect(Object.keys(s)).toEqual(["wireguard"]);
    expect(s.wireguard.tunnels.map((t) => [t.name, t.up])).toEqual([["wg9", false]]);
    await expect(n.run("xray", "up")).rejects.toThrow("No xray up in this app.");
  });
});
