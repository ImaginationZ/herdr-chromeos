// src/herdr/herdr.ts against herdr-app's defaults/herdr.d.ts (a5b0c75000d0):
// every function the spec declares is exported, with a type the spec's
// callers can use. tests/herdr/types.test.ts runs tsc on this file.

import * as Real from "../../../src/herdr/herdr.ts";
import type * as Spec from "../../../upstream/herdr-app/defaults/herdr.d.ts";

type S = typeof Spec;
export const checked: { [K in keyof S]: S[K] } = Real;
