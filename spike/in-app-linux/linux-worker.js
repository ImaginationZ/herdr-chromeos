// The in-app Linux in a dedicated worker: the SDK's runtime, its WebAssembly
// memory and its own workers live in this worker's isolate, which the page
// terminates on close, so none of it stays (frame.html and the page itself
// keep what the runtime grew). The app's calls go to the page by messages
// (worker-host.js).
import "/app/trusted-types.js";
import { setAppCalls, start, stats } from "./linux.js";

const carriers = new Map();
const programs = new Map();
let next = 1;
let linux = null;

setAppCalls({
  openCarrier(host, port) {
    const id = next++;
    return new Promise((resolve, reject) => {
      const c = { onData: null, onEnd: null, early: [] };
      carriers.set(id, { c, resolve, reject });
      postMessage({ t: "open", id, host, port });
    });
  },
  shell({ argv, cols, rows, write, exit }) {
    const id = next++;
    programs.set(id, { write, exit });
    postMessage({ t: "shell", id, argv, cols, rows });
    return {
      input: (b) => postMessage({ t: "input", id, b }),
      resize: (c, r) => postMessage({ t: "resize", id, c, r }),
      kill: () => postMessage({ t: "kill", id }),
    };
  },
});

onmessage = async (e) => {
  const m = e.data;
  switch (m.t) {
    case "opened": {
      const entry = carriers.get(m.id);
      const c = entry.c;
      entry.resolve({
        write: (b) => postMessage({ t: "cw", id: m.id, b }),
        close: () => {
          carriers.delete(m.id);
          postMessage({ t: "cc", id: m.id });
        },
        onData: (f) => {
          c.onData = f;
          for (const b of c.early.splice(0)) f(b);
        },
        onEnd: (f) => (c.onEnd = f),
      });
      break;
    }
    case "open-failed":
      carriers.get(m.id)?.reject(new Error(m.error));
      carriers.delete(m.id);
      break;
    case "cd": {
      const c = carriers.get(m.id)?.c;
      if (c?.onData) c.onData(m.b);
      else c?.early.push(m.b);
      break;
    }
    case "ce":
      carriers.get(m.id)?.c.onEnd?.(m.reason);
      carriers.delete(m.id);
      break;
    case "out":
      programs.get(m.id)?.write(m.b);
      break;
    case "exit":
      programs.get(m.id)?.exit(m.status);
      programs.delete(m.id);
      break;
    case "shell-error": {
      const p = programs.get(m.id);
      p?.write(new TextEncoder().encode(`${m.error}\r\n`));
      p?.exit(127);
      programs.delete(m.id);
      break;
    }
    case "start":
      try {
        linux = await start({ ...m.opts, onOutput: (s) => postMessage({ t: "output", s }) });
        linux.exited.then((o) => postMessage({ t: "exited", code: o.code ?? o.exitCode, reason: o.reason }));
        postMessage({ t: "started", timings: { sdk: linux.timings.sdk, started: linux.timings.started } });
      } catch (err) {
        postMessage({ t: "start-failed", error: String(err?.stack ?? err) });
      }
      break;
    case "type":
      await linux?.type(m.s);
      break;
    case "resize":
      linux?.resize(m.c, m.r);
      break;
    case "stats":
      postMessage({ t: "stats", stats: JSON.parse(JSON.stringify(stats)) });
      break;
    case "close":
      await linux?.close().catch(() => {});
      postMessage({ t: "closed", stats: JSON.parse(JSON.stringify(stats)) });
      break;
  }
};
