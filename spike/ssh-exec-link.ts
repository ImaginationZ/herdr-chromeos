// Feasibility spike: Doriterm's packages/client, unchanged, over an SSH exec
// channel running `hc connect` (here the OpenSSH client as the SSH layer, via
// Doriterm's own ProcessLink). Run with bun:
//   DORITERM=<clone> bun spike/ssh-exec-link.ts
// It makes one short-lived terminal in the target's default hc session,
// labeled herdr-chromeos-spike, and removes it before exiting.
const root = process.env["DORITERM"];
if (!root) throw new Error("set DORITERM to a Doriterm checkout");
const { HcConnection } = await import(`${root}/packages/client/src/connection.ts`);
const { ProcessLink } = await import(`${root}/packages/client/src/process-link.ts`);
const { FirstPaint } = await import(`${root}/packages/client/src/first-paint.ts`);

const home = process.env["HOME"]!;
const t0 = performance.now();
const ms = () => `${(performance.now() - t0).toFixed(0)} ms`;
const child = Bun.spawn(
  ["ssh", "-T", "-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${home}/ovis-chromeos-test/known_hosts_2223`,
    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-i", `${home}/ovis-chromeos-test/hc_test_key`,
    "-p", "2223", `${process.env["USER"]}@127.0.0.1`],
  { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
);
const conn = await HcConnection.open(new ProcessLink(child));
console.log(`hello: hc ${conn.hello.version}, core ${conn.hello.core?.name} (${ms()})`);
const list = await conn.call("terminal.list", {}, { timeoutMs: 10_000 });
console.log(`terminal.list: ${list.terminals.length} terminals (${ms()})`);
const ev = await conn.call("doc.get", { name: "herdr-app" }, { timeoutMs: 10_000 }).then(
  (d: any) => `layout document herdr-app: ${d ? "present" : "absent"}`, (e: any) => `doc.get herdr-app: ${e?.message}`);
console.log(ev);

const sh = await conn.call("terminal.run", { argv: ["/bin/sh"], env: { PS1: "$ " } }, { timeoutMs: 10_000 });
try {
  await conn.call("terminal.label", { terminal: sh.address, set: { "herdr-chromeos": "spike" } }, { timeoutMs: 10_000 }).catch(() => {});
  const stream = await conn.attach({ terminal: sh.address, cols: 80, rows: 24 });
  const dec = new TextDecoder();
  let screen = "";
  const fp = new FirstPaint();
  const painted = new Promise<void>((r) => stream.onData((b: Uint8Array) => { if (fp.read(b) === "painted") r(); }));
  const ok = new Promise<void>((r) => stream.onData((b: Uint8Array) => { screen += dec.decode(b, { stream: true }); if (/^herdr-chromeos-ok\r?$/m.test(screen)) r(); }));
  await painted;
  console.log(`attached ${sh.address}, first paint (${ms()})`);
  const typed = performance.now();
  stream.write("echo herdr-chromeos-ok\n");
  await ok;
  console.log(`typed and saw output, round trip ${(performance.now() - typed).toFixed(0)} ms`);
} finally {
  await conn.call("terminal.kill", { terminal: sh.address }, { timeoutMs: 10_000 }).catch((e: any) => console.log("kill:", e?.message));
  await conn.call("terminal.rm", { terminal: sh.address }, { timeoutMs: 10_000 }).catch((e: any) => console.log("rm:", e?.message));
}
const after = await conn.call("terminal.list", {}, { timeoutMs: 10_000 });
console.log(`cleaned up: ${after.terminals.length} terminals (${ms()})`);
conn.close?.();
process.exit(0);
