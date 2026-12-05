// One screen of tests/workspace/size-control.test.ts: a pane's terminal view
// (src/workspace/terminal.ts) filling the page, attached through Doriterm's
// HcConnection over a WebSocket to the in-app core, which the test server
// hands to core.serve. window.__sc gives the test the view.

import { TerminalPane } from "../../../src/workspace/terminal.ts";
import { HcConnection } from "../../../upstream/doriterm/packages/client/src/connection.ts";

function socketLink(url) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const data = new Set();
  const ends = new Set();
  ws.addEventListener("message", (e) => {
    const bytes = new Uint8Array(e.data);
    for (const l of data) l(bytes);
  });
  ws.addEventListener("close", () => {
    for (const l of ends) l(undefined);
  });
  const link = {
    send: (b) => ws.send(b),
    onData: (l) => (data.add(l), () => data.delete(l)),
    onClose: (l) => (ends.add(l), () => ends.delete(l)),
    close: () => ws.close(1000),
  };
  return new Promise((ok, fail) => {
    ws.addEventListener("open", () => ok(link), { once: true });
    ws.addEventListener("error", () => fail(new Error("socket failed")), { once: true });
  });
}

const connection = await HcConnection.open(await socketLink(`ws://${location.host}/core`));
const box = document.createElement("div");
Object.assign(box.style, { position: "absolute", inset: "0" });
document.body.append(box);
const pane = new TerminalPane({
  connection,
  address: new URLSearchParams(location.search).get("terminal") ?? "fake/t1",
  look: {
    foreground: "#d8dee9", background: "#16181b", cursor: "#d8dee9", selection: "#3b4252",
    palette: Array.from({ length: 16 }, () => "#888888"),
    fontFamily: "JetBrains Mono", fontSize: 13, lineHeight: 1, padding: [4, 4],
  },
});
box.append(pane.element);
await pane.ready;
window.__sc = { pane, features: [...connection.features] };
document.body.dataset.ready = "1";
