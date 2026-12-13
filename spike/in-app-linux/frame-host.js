// The page's side of the in-app Linux frame (no SDK here): start() adds a
// hidden same-origin iframe running linux.js and resolves its handle, whose
// close() also removes the frame, so the runtime's memory can go with it.
export const stats = () => document.querySelector("iframe[data-in-app-linux]")?.contentWindow?.linuxModule?.stats;
let last = null;
export async function start(opts) {
  const frame = document.createElement("iframe");
  frame.dataset.inAppLinux = "";
  frame.hidden = true;
  const ready = new Promise((resolve, reject) => {
    frame.addEventListener("load", () => {
      const w = frame.contentWindow;
      if (w.linuxModule) resolve(w.linuxModule);
      else w.addEventListener("linux-ready", () => resolve(w.linuxModule), { once: true });
    }, { once: true });
    setTimeout(() => reject(new Error("the in-app Linux frame did not load")), 20_000);
  });
  frame.src = new URL("./frame.html", import.meta.url).href;
  document.body.append(frame);
  const m = await ready;
  const handle = await m.start(opts);
  last = m.stats;
  const close = handle.close;
  handle.close = async () => {
    await close();
    last = JSON.parse(JSON.stringify(m.stats));
    frame.remove();
  };
  handle.stats = () => JSON.parse(JSON.stringify(m.stats));
  return handle;
}
export const lastStats = () => (last ? JSON.parse(JSON.stringify(last)) : null);
