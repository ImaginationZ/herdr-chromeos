// Reports whether the bare import "gpui-kit" resolved through importmap.html's inline map.
import("gpui-kit").then(
  () => (document.body.dataset.importmap = "resolved"),
  (e) => (document.body.dataset.importmap = `failed: ${e.message}`),
);
