// The "gpui-kit" module the mods import, for the DOM: `View`, `div`, `svg`,
// `image` (api/gpui-kit.d.ts at herdr-app a5b0c75000d0). Only what the
// target mods use; anything else fails at import or call, not silently.

import { element } from "./element.js";

export { View } from "./host.js";

/** `div()`: a block element; `flex()` and friends make it a flex container. */
export const div = () => element("div");

/** `svg(path)`: a one-color glyph from the app home, drawn in the text color. */
export const svg = (path) => element("svg", path);

/** `image(path)`: a picture from the app home, in its own colors. */
export const image = (path) => element("image", path);
