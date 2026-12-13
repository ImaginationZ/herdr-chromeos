// The page's side of the in-app Linux worker (linux-worker.js): the app's
// carriers and This computer's commands, run here for the worker's messages.
// close() ends the in-app Linux and terminates the worker.
const app = globalThis;
export async function start(opts) {
  const w = new Worker(new URL("./linux-worker.js", import.meta.url), { type: "module", name: "in-app Linux" });
  const carriers = new Map();
  const programs = new Map();
  const waiting = new Map();
  const wait = (t) => new Promise((resolve) => waiting.set(t, resolve));
  let screen = "";
  let exitedResolve;
  const exited = new Promise((r) => (exitedResolve = r));
  w.onerror = (e) => console.error(`in-app Linux worker: ${e.message}`);
  w.onmessage = async (e) => {
    const m = e.data;
    switch (m.t) {
      case "output":
        screen += m.s;
        break;
      case "open":
        try {
          const c = await app.herdrSpike.openCarrier(m.host, m.port);
          carriers.set(m.id, c);
          w.postMessage({ t: "opened", id: m.id });
          c.onData((b) => w.postMessage({ t: "cd", id: m.id, b: new Uint8Array(b) }));
          c.onEnd((reason) => {
            carriers.delete(m.id);
            w.postMessage({ t: "ce", id: m.id, reason });
          });
        } catch (err) {
          w.postMessage({ t: "open-failed", id: m.id, error: String(err?.message ?? err) });
        }
        break;
      case "cw":
        carriers.get(m.id)?.write(m.b);
        break;
      case "cc":
        carriers.get(m.id)?.close();
        carriers.delete(m.id);
        break;
      case "shell": {
        const p = app.herdrSsh.shell({
          argv: m.argv,
          env: { TERM: "xterm-256color" },
          cols: m.cols,
          rows: m.rows,
          write: (b) => w.postMessage({ t: "out", id: m.id, b: new Uint8Array(b) }),
          exit: (status) => {
            programs.delete(m.id);
            w.postMessage({ t: "exit", id: m.id, status });
          },
          host: app.herdrSpike.host,
        });
        if (p.error) w.postMessage({ t: "shell-error", id: m.id, error: p.error });
        else programs.set(m.id, p);
        break;
      }
      case "input":
        programs.get(m.id)?.input(m.b);
        break;
      case "resize":
        programs.get(m.id)?.resize(m.c, m.r);
        break;
      case "kill":
        programs.get(m.id)?.kill();
        break;
      case "exited":
        exitedResolve(m);
        break;
      default:
        waiting.get(m.t)?.(m);
        waiting.delete(m.t);
        if (m.t === "started") waiting.get("start-failed") && waiting.delete("start-failed");
    }
  };
  const started = wait("started");
  const failed = wait("start-failed").then((m) => Promise.reject(new Error(m.error)));
  w.postMessage({ t: "start", opts });
  const { timings } = await Promise.race([started, failed]);
  return {
    timings,
    exited,
    type: (s) => w.postMessage({ t: "type", s }),
    screen: () => screen,
    clear: () => {
      screen = "";
    },
    resize: (c, r) => w.postMessage({ t: "resize", c, r }),
    async stats() {
      const p = wait("stats");
      w.postMessage({ t: "stats" });
      return (await p).stats;
    },
    async close() {
      const p = wait("closed");
      w.postMessage({ t: "close" });
      await Promise.race([p, new Promise((r) => setTimeout(r, 5000))]);
      w.terminate();
      for (const c of carriers.values()) c.close();
      for (const p of programs.values()) p.kill();
      carriers.clear();
      programs.clear();
    },
  };
}
