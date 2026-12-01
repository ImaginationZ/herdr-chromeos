// The first script the page runs: Chrome enforces Trusted Types in an
// Isolated Web App (`require-trusted-types-for 'script'`). This default
// policy lets through only what Doriterm's build was seen to need, and
// nothing that runs as script:
//   - HTML: the empty string only (`innerHTML = ""` clears in @wterm/dom);
//   - script URLs: this app's own files (Workers, pdf.js's worker);
//   - script text: never.
// Anything else throws, and says where, so a new sink in an upstream update
// shows up in the CSP check instead of passing silently. (docs/upstream.md)
(() => {
  if (!self.trustedTypes || !self.trustedTypes.createPolicy) return;
  const sameOrigin = (url) => {
    const parsed = new URL(url, location.href);
    if (parsed.origin === location.origin || parsed.protocol === "blob:") return parsed.href;
    throw new TypeError(`herdr-chromeos: script URL from another origin refused: ${parsed.origin}`);
  };
  self.trustedTypes.createPolicy("default", {
    createHTML(html) {
      if (html === "") return "";
      throw new TypeError(`herdr-chromeos: HTML refused by the Trusted Types policy (${String(html).slice(0, 60)})`);
    },
    createScriptURL: sameOrigin,
    createScript() {
      throw new TypeError("herdr-chromeos: script text refused by the Trusted Types policy");
    },
  });
})();
