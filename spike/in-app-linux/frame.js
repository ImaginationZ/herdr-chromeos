// The in-app Linux's own document: the SDK, its WebAssembly memory and its
// workers belong to this frame, and go when the page removes it.
import * as linux from "./linux.js";
globalThis.linuxModule = linux;
globalThis.dispatchEvent(new Event("linux-ready"));
