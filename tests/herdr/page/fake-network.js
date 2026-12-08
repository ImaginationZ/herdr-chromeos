// Stand-ins for herdrSsh.tailnet, .wireguard and .xray (go/wasm), as
// app/network.ts calls them, for Settings > Network in the herdr module's
// end-to-end page (?network=1). They keep state as the real ones do, record
// each call, and hold what the test drives: a pending Tailscale login, the
// file ChromeOS's picker gives. The real components run in tests/e2e.

export function fakeNetwork() {
  const calls = [];
  let pick = null;
  const opened = [];
  let clock = Date.parse("2026-12-07T12:00:00Z");

  // Tailscale: NoState until up; a login link until the test completes it, or Running at once with an auth key.
  const ts = { state: "NoState", authURL: "", joined: false, finish: null };
  const tailnet = {
    async status() {
      const self = ts.state === "Running" ? { name: "herdr-chromeos", dns: "herdr-chromeos.tailnet.test", ips: ["100.64.0.7", "fd7a:115c:a1e0::7"] } : { name: "", dns: "", ips: [] };
      return { state: ts.state, authURL: ts.authURL, self, peers: ts.state === "Running" ? 2 : 0, online: ts.state === "Running" ? 1 : 0 };
    },
    up(o, browse) {
      calls.push(["tailscale.up", o]);
      if (ts.joined || o.authKey) {
        ts.state = "Running";
        ts.joined = true;
        return Promise.resolve("running");
      }
      ts.state = "NeedsLogin";
      return new Promise((resolve) => {
        ts.finish = resolve;
        setTimeout(() => {
          ts.authURL = "https://login.tailnet.test/a/0123abcd";
          browse(ts.authURL);
        }, 50);
      });
    },
    cancelUp() {
      calls.push(["tailscale.cancelUp"]);
      ts.finish?.("cancelled");
      ts.finish = null;
      ts.authURL = "";
    },
    async down() {
      calls.push(["tailscale.down"]);
      this.cancelUp();
      if (ts.joined) ts.state = "Stopped";
    },
    async logout() {
      calls.push(["tailscale.logout"]);
      ts.state = "NoState";
      ts.joined = false;
    },
  };
  const completeLogin = () => {
    ts.state = "Running";
    ts.joined = true;
    ts.authURL = "";
    ts.finish?.("running");
    ts.finish = null;
  };

  // WireGuard: the tunnels up, each from the text it was given.
  const up = new Map();
  let keys = 0;
  const parse = (text) => {
    if (!/^\s*\[Interface\]/im.test(text)) throw new Error("line 1: a key outside [Interface] or [Peer]");
    return { warnings: /^\s*Table\s*=/im.test(text) ? ["Table is ignored here"] : [] };
  };
  const wireguard = {
    async status() {
      return [...up.values()].map((t) => ({
        name: t.name, path: t.path, addresses: ["10.9.0.2/32"], dns: [],
        peers: [{ endpoint: "127.0.0.1:51820", allowedIPs: ["10.9.0.0/24"], lastHandshake: clock - 65_000, rx: 1024, tx: 2048 }],
      }));
    },
    async up(name, path, text) {
      calls.push(["wireguard.up", name, path]);
      if (up.has(name)) throw new Error(`\`${name}' already exists`);
      if (!/PrivateKey\s*=\s*\S+/.test(text)) throw new Error(`${path}: [Interface] has no PrivateKey`);
      const r = parse(text);
      up.set(name, { name, path, text });
      return r;
    },
    async down(name) {
      calls.push(["wireguard.down", name]);
      if (!up.delete(name)) throw new Error(`\`${name}' is not a WireGuard interface`);
    },
    async parse(text) {
      return parse(text);
    },
    async genkey() {
      keys++;
      calls.push(["wireguard.genkey"]);
      return { privateKey: `${"P".repeat(42)}${keys}=`, publicKey: `${"Q".repeat(42)}${keys}=` };
    },
  };

  // Xray: running from a config or not; its log with a user ID and an email in it, as Xray's access log has.
  const xr = { running: false, config: "", kept: "", since: 0 };
  const xray = {
    async status() {
      return {
        running: xr.running, config: xr.config, since: xr.since, kept: xr.kept,
        inbounds: xr.running
          ? [{ tag: "socks-in", protocol: "socks", address: "127.0.0.1:10808", listener: "listening" }, { tag: "http-in", protocol: "http", address: "127.0.0.1:10809", listener: "no TCPServerSocket: not an installed app" }]
          : [],
        warnings: xr.running ? ["inbound socks-in: no listen address: listening on 127.0.0.1"] : [],
      };
    },
    async up(path, text) {
      calls.push(["xray.up", path]);
      JSON.parse(text);
      Object.assign(xr, { running: true, config: path, kept: path, since: clock });
    },
    async down() {
      calls.push(["xray.down"]);
      if (!xr.running) throw new Error("xray is not running (xray up)");
      Object.assign(xr, { running: false, config: "", kept: "" });
    },
    async check(text) {
      try {
        JSON.parse(text);
      } catch (e) {
        throw new Error(`infra/conf/serial: failed to read config: ${e.message}`);
      }
      return { warnings: [] };
    },
    log(n) {
      return [
        "app: Xray 26.11.9 started from /home/herdr-chromeos/.config/xray/config.json",
        "from 127.0.0.1:50000 accepted tcp:127.0.0.1:22 [socks-in -> proxy] email: someone@host.invalid",
        "proxy/vless: user 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0 connected",
      ].slice(-n);
    },
  };

  return {
    calls,
    opened,
    polls: 0,
    modules: { tailnet, wireguard, xray },
    pickFile: async (kind) => {
      calls.push(["pick", kind]);
      const p = pick;
      pick = null;
      return p;
    },
    open: (url) => opened.push(url),
    now: () => clock,
    /** What ChromeOS's picker gives next (null: dismissed). */
    willPick: (f) => (pick = f),
    completeLogin,
    tick: (ms) => (clock += ms),
    upNames: () => [...up.keys()],
  };
}
