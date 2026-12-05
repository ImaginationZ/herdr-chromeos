// hc's SIZE_CONTROL frames (kind 7, core → viewer: u16 LE cols, u16 LE rows,
// flags with bit 0 "this viewer leads") for Doriterm's TerminalStream, which
// drops frame kinds it does not know (packages/client terminal-stream.ts at
// the pinned commit). Its `frame` is wrapped once, on the prototype, so a
// frame that arrives in the same chunk as the attach reply is not lost:
// frames before the first listener are held, as the stream holds its data.
// A candidate for Doriterm itself (docs/upstream.md); until then this is the
// seam, and Doriterm's code is unchanged.

import { TerminalStream } from "../../upstream/doriterm/packages/client/src/terminal-stream.ts";

/** wire.rs SIZE_CONTROL. */
export const SIZE_CONTROL = 7;

export interface SizeControl {
  cols: number;
  rows: number;
  /** This viewer sets the terminal's size. */
  leads: boolean;
}

interface Slot {
  held: SizeControl[];
  listener: ((s: SizeControl) => void) | null;
}

const slots = new WeakMap<object, Slot>();
const slot = (s: object): Slot => {
  let v = slots.get(s);
  if (!v) slots.set(s, (v = { held: [], listener: null }));
  return v;
};

type FrameFn = (frame: { channel: number; kind: number; payload: Uint8Array }) => void;
const proto = TerminalStream.prototype as unknown as { frame: FrameFn; __herdrSizeControl?: true };
if (!proto.__herdrSizeControl) {
  const original = proto.frame;
  proto.frame = function (this: TerminalStream, frame) {
    if (frame.kind !== SIZE_CONTROL) return original.call(this, frame);
    if (this.state !== "open" || frame.payload.byteLength < 5) return;
    const v = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
    const s: SizeControl = { cols: v.getUint16(0, true), rows: v.getUint16(2, true), leads: (v.getUint8(4) & 1) === 1 };
    const sl = slot(this);
    if (sl.listener) sl.listener(s);
    else sl.held.push(s);
  };
  proto.__herdrSizeControl = true;
}

/** Calls `listener` with each SIZE_CONTROL the stream gets, those held so far first. */
export function onSizeControl(stream: object, listener: (s: SizeControl) => void): void {
  const sl = slot(stream);
  sl.listener = listener;
  for (const s of sl.held.splice(0)) listener(s);
}
