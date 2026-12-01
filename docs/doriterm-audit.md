# Doriterm audit for an hc ChromeOS IWA client (SSH ByteLink)

Clone: `/tmp/claude-1000/-home-zenghuang-Projects/f4c95ab1-e6e2-4335-862c-2e4f9a7cbded/scratchpad/ref/doriterm`, branch `dev`.
HEAD = `9568c7be1af4d1bc10c3c47d2da2d31190a8a2f3` (2026-12-01 15:34 +0900).
The plan's `8433f4eb8cb2...` (2026-12-01 15:04 +0900) is 3 commits behind, about 30 minutes older. None of the 3 commits touches the parts below:
`98a43612` (ghostty-wasm test teardown), `7551fa3b` (Files tree follows other clients), `9568c7be` (history-scroll layout perf).
All paths below are relative to the clone. "L" means line.

## 1. ByteLink and HcConnection

- **Interface**, `packages/client/src/link.ts:8-18`: `send(bytes: Uint8Array): void`, `onData(listener) -> Unsubscribe`, `onClose(listener(error|undefined)) -> Unsubscribe` (fires once, with an Error if the link failed), `close()`, and an optional `lost?(reason): boolean`, which only a resumable link implements. The doc comment at L3-7 says: "A reliable, ordered byte pipe ... The host WebSocket, an E2EE session, `hc connect` over stdio and in-memory tests all implement it."
- **Framing**: it is a plain byte stream. It needs no message boundaries.
  - `Wire.#receive` (`packages/client/src/wire.ts:129-147`) feeds chunks to `HelloReader` and then to `FrameDecoder`.
  - The decoder's comment says "Chunk boundaries may fall anywhere, including inside a header" (`packages/protocol/src/frame.ts:69-75`, class at L77).
  - `send` may be given any number of bytes, which are always whole frames from the client side.
- **Hello** (`connection.ts:127-142`, `wire.ts:59-66`):
  - The client writes `HELLO_REQUEST_LINE`, a plain JSON-RPC line `{"id":0,"method":"hello","params":{"framed":true}}\n` (`hello.ts:42`). It skips this write when `helloSent` is set, which is the Noise-folded case.
  - It waits up to 10 s (`DEFAULT_HANDSHAKE_TIMEOUT_MS`, `connection.ts:74`).
  - `HelloReader` (`hello.ts:48-65`) **skips lines that are not the hello reply ("an ssh banner on a remote `hc connect`")**. It turns `hc connect`'s own `{"error":{...}}` startup line into an error (L102-114). Every byte after the reply's LF is framed.
- **Version negotiation** (`hello.ts:67-100`): there is no real negotiation, only a gate.
  - `generation` must be 1 (`generation.ts`). A newer or older core raises `HcCoreMismatchError`.
  - `version` must be at least `HC_VERSION_FLOOR = "0.1.17"` (`packages/protocol/src/hc-version.ts:5`).
  - Every method in `USES` must be present (`hello.ts:23-37`): terminal.run/list/get/kill/label/attach/read/keys, doc.get/set, events.subscribe, machine.list.
  - `framed` must be true.
  - `features` is kept as a set. Kind 6 `automatic_input` is used only when both the feature list and the attach reply offer it (`connection.ts:158-168`).
- **Flow control**:
  - `attach(params, {autoCredit})` registers a `TerminalStream` (`connection.ts:159-169`).
  - With autoCredit (the default), the client returns credit on delivery (`terminal-stream.ts:187-190`). With `autoCredit:false`, the caller calls `consumed(n)`, which sends CREDIT frames (`terminal-stream.ts:126-133`).
  - The web passes `autoCredit:false` and credits after writing to the VT (`apps/web/src/terminal/use-terminal-attach.ts:240`, `:323`; `opening-attach.ts:120,156`).
  - The window is hc's 256 KiB (architecture.md section 4). It is independent of any SSH channel window.
  - Event feeds have a 45 s heartbeat timeout that closes the connection as `HcLinkSilentError` (`connection.ts:172-189`).
- **Can it be `hc connect` over SSH?** Yes, by design.
  - `ProcessLink` (`packages/client/src/process-link.ts`, exported as `@doriface/client/process-link`, `packages/client/package.json` exports) is a Bun-only ByteLink over a child's stdio.
  - An SSH exec channel maps onto it directly. stdout goes to `onData`. `send` writes to channel data. `close` is channel EOF (`process-link.ts:165-170`). `onClose` gets an error on a non-zero exit (L172-183). stderr is ignored.
  - `lost` can be left out. The connection then closes, and `ConnectionStore` redials with backoff.
- **Existing non-relay implementations**:
  - `ProcessLink`, used by `packages/client/src/hc.integration.test.ts:8,25-26` and by the `direct` mode of the latency bench (`apps/host/scripts/latency-bench.ts:12,99`).
  - `createMemoryLinkPair` (`link.ts:57-64`), together with `packages/client/src/testing/fake-core.ts`.
  - `apps/web/src/connection/ws-link.ts`, a plaintext WebSocket used for loopback mode.
  - `apps/host/src/connect/pipe.ts` on the host side.
  - The relay/Noise ones: `packages/crypto/src/secure-link.ts`, `packages/relay-client/src/websocket-link.ts`, `session-link.ts`.
- `packages/client` is small: about 2,973 lines including tests, and it depends only on `@doriface/protocol`.

## 2. apps/web boot and an SSH plug point

**What runs at startup** (`apps/web/src/main.tsx`):
- `checkBaseline`, `startAppearance`, `captureInstallPrompt` (L47-49).
- `startEdgeProbe`, which is a no-op unless `?edgeprobe=1` (L50; `pwa/edge-probe.ts:38-45`).
- The service worker is registered **only when `location.protocol` is http: or https:**. Otherwise `removeServiceWorkers()` runs (L62-94). An IWA origin (`isolated-app:`) therefore takes the no-SW branch.
- `keepStorageOnceOpen` (L95).
- Outside desktop: `restoreMembership()`, which is a local IndexedDB sweep of mesh identities (`mesh/membership-lifecycle.ts:144-152`). Then `followRoster()`, `bootConnection()` and `bootState.settle()` (L101-111).
- Module load also constructs `connectionStore = new MeshConnections(loadSettings(), s => new ConnectionStore(s, connect, save))` (`connection/store.ts:528-534`) and `resumeOnWake`.
- No pairing, Noise or relay code runs unless the saved mode is `relay` with a paired member. With nothing configured, the workspace route shows `<FirstRun>` (`routes/workspace-route.tsx:85`).

**Where SSH plugs in.** There is a working non-relay path to copy: `mode: "loopback"`.
- `ConnectionMode = "relay" | "loopback"` (`connection/settings.ts:2`). It is loaded at L128.
- `openOnPath()` in `connection/connect.ts:138-149` handles loopback as: `openWebSocketLink(url, [subprotocol, token])`, then `HcConnection.open(link)`, with `path:"loopback"`.
- An SSH branch would sit beside it: `if (settings.mode === "ssh") return { connection: await HcConnection.open(await openSshLink(settings, signal)), path: "loopback" }`.
- Loopback is already single-member, with no roster or crypto (`mesh-connections.ts:271-273`, `:377`; `store.ts:408,448`).
- Release builds already show the loopback Gateway/Token fields when the mode is saved as loopback (`settings/connection-section.tsx:97-105`).

**Files to modify, as a minimum.** About 4 to 6 edited files plus 1 new file:
1. `connection/settings.ts`: the mode and its fields.
2. `connection/connect.ts`: the branch.
3. New `connection/ssh-link.ts`: Direct Sockets `TCPSocket` → SSH transport → exec `hc connect`.
4. `settings/connection-section.tsx`: the form.
5. Optionally `routes/workspace-route.tsx` or `pair/first-run.tsx`, so first run offers SSH instead of "Join a mesh".
6. Optionally `ConnectionPath` and labels. About 18 files compare `mode === "loopback"`, mostly for labels: `grep '"loopback"'`.

A cheaper trick is to keep `mode:"loopback"` and branch on an `ssh://` scheme in `loopbackUrl` before `loopbackOnly()` (`connect.ts:139`). That needs 2 files plus the link.

IWA packaging is extra work outside the app code:
- `.well-known/manifest.webmanifest` with `isolated_app` and the direct-sockets permissions policy.
- Signed web bundle tooling.
- The Trusted Types shims from section 5.

Doriterm has no SSH or Direct Sockets code (`grep TCPSocket` finds nothing). The SSH library is the real work.

**Can crypto, relay-client and mesh be cut out?**
- `@doriface/crypto`, `relay-client`, `mesh` and `vault` are imported by 45 non-test files in apps/web: mesh 17, connection 7, vault 7, pair 5, push 3, settings 3, sw, desktop, workspace.
- `connect.ts:3-4` imports `secureLink` and `connectRelayClient` statically.
- Removing them would be a large refactor. It is also unnecessary: they are inert unless relay mode is used. Leave them in the bundle.

## 3. Multiple machines

There are two levels.
- **Doriterm mesh members.** `MeshConnections` (`connection/mesh-connections.ts:40-60`) holds one `ConnectionStore`, and so one `HcConnection`, per member.
  - Members are `MemberTarget {hostId, hostName, hostKey, directUrl, meshId?}` (`settings.ts:4-17`), which are relay identities. Loopback is a single, hostId-less member (L271-273).
  - Holding N SSH targets as members means generalising `MemberTarget` and `member-scope.ts`: a moderate change.
- **hc's own machine mesh.** One core's roster reads `machine.list` (`roster/machines.ts`, `roster/roster.ts`). It shows every machine that core has added. Calls are routed with `on` (for example `files/read-folder.ts:15`). `LayoutDocs` keeps one layout document per connected machine (architecture.md section 10).
  - `machine.add` takes an ssh `target` or a `via` command (`packages/protocol/src/__generated__/hc-api.ts:818-838`).
  - So **one SSH line to a hub hc already gives a multi-machine UI** with no Doriterm mesh at all. This is the low-effort route.

The UI is not tied to the Doriterm host mesh for this. Machine rows come from hc.

## 4. Layout

The client reads and writes hc's shared core documents. It does not keep its own layout.
- `LAYOUT_DOC = "herdr-app"` (`packages/protocol/src/layout/document.ts:6`).
- The shape is `{spaces:[{id,name,folder,tabs:[{id,name,root:Node}]}]}`, where `Node.type` is one of block/row/column/stack (architecture.md L188).
- Writes are CAS through `doc.get`/`doc.set` with a version. On a conflict, the client re-reads and makes its edit again, up to 8 tries (`layout/sync.ts:29,52`). herdr-app instead replaces its model on conflict.
- Doriterm also writes its own documents on the core:
  - `doriface` for machine order (`layout/order.ts:9`).
  - `doriface-pins` (`layout/pins.ts:11`).
  - `doriterm.ui` (`panels/ui-doc.ts:11`).
- The host writes `doriface-host` (`protocol/src/host-info.ts:4`). Without a host it is simply absent.
- Private view state (focus, zoom, seen) stays local (architecture.md L189).

## 5. CSP and Trusted Types (built `apps/web/dist`, checked)

- **Inline scripts**: none. The source `index.html:50` has one external module script. The built `dist/index.html` has one `<script type="module" src=/assets/index-*.js>`, modulepreload links and a stylesheet. The theme-color meta is injected as a tag, not a script (`vite.config.ts:55-61`).
- **eval / new Function**: not in app bundles. It appears only in `pdf.worker.min.mjs`, where pdf.js feature-detects it and falls back. Zod is aliased to a jitless shim (`vite.config.ts:83-86`, `src/vault/jitless.ts`).
- **innerHTML.** The repo patches `@wterm/dom` (`patches/@wterm%2Fdom@0.5.9.patch:990,1004`) to replace the row `innerHTML` and `createContextualFragment` with DOM nodes. **Three `innerHTML = ""` remain** in patched `@wterm/dom` (`wterm.js:1797`, `renderer.js:466`, `renderer.js:1646` in `node_modules/.bun/@wterm+dom@0.5.9/...`). **These throw under `require-trusted-types-for 'script'`** unless a default policy exists. The fix is trivial: change them to `replaceChildren()` in the existing patch. React's bundled `innerHTML` is only the `<script>` element creation path and `dangerouslySetInnerHTML`, and the app uses neither (grep found none).
- **Workers.** These sinks need a TrustedScriptURL under TT, so a small default or named policy is needed, installed as the first imported module:
  - `new Worker(new URL(...))` in `vault/use-mesh-vault.ts:21` and `perf/offscreen-probe.ts:26`.
  - `pdfjs.GlobalWorkerOptions.workerSrc` (`viewer/pdf-view.tsx:21`), which pdf.js passes to `new Worker`.
  - An audio worklet (`pcm-worklet`) for voice.
- **importScripts, document.write, srcdoc**: none in the bundles.
- **Service worker** (`src/sw.ts`, vite-plugin-pwa injectManifest): skipped under a non-http(s) protocol (`main.tsx:63`).
- **wasm**:
  - `@doriface/ghostty-wasm` exports `ghosttyWasmUrl = new URL("../wasm/ghostty-vt.wasm", import.meta.url)` (`packages/ghostty-wasm/src/index.ts:10-17`).
  - `@wterm/ghostty` `compileWasm(url)` runs `fetch(url)` then `WebAssembly.compileStreaming`, falling back to `WebAssembly.compile(bytes)` (`dist/wasm-bindings.js:43-64`).
  - `@wterm/core` also ships a base64 inline wasm (`wasm-inline.js`, bundled into `workspace-*.js`), loaded by dynamic import only when no URL is given.
  - Both paths need only `'wasm-unsafe-eval'` and `connect-src 'self'`.
- **Fonts**: all self-hosted. `@fontsource-variable/jetbrains-mono` (`packages/ui/src/styles/base.css:2`), local woff2 files for Nerd Font, Noto and Powerline (`terminal-fonts.css`), and pdf.js standard fonts bundled. No Google Fonts and no CDN.
- **External hosts in the bundle**: the default relay `wss://relay-doriface.omo.dev` (`settings.ts:50`), `push-doriface.omo.dev` (web push), `api.soniox.com` (opt-in voice dictation, `vault/mesh-vault.ts:21`), `get.doriterm.com` (an install link). No analytics in apps/web: no posthog in the bundle.

## 6. Build

- Bun is required: `engines.bun >=1.4.4` and `packageManager bun@1.4.4` (root `package.json`). It works with local bun 1.4.5.
- Workspaces are `apps/*`, `packages/*` and `tests/relay`. `patchedDependencies` patches `@wterm/dom` and `@wterm/ghostty`, and bun applies them on install.
- One dependency comes from GitHub: `typevault` at commit `c8e05fe`.
- Verified commands:
  - `BUN_INSTALL_CACHE_DIR=<scratch> bun install --frozen-lockfile --ignore-scripts`: 831 packages, about 6 s.
  - `cd apps/web && bun run build` (`vite build`): about 2 s, an 8.0 MB `dist/` (two ghostty wasm files, fonts, pdf.js, sw.js).
- `vite.config.ts` reads `../desktop/package.json` for the version (L17-20) and `packages/ui` themes (L7), so it needs the whole repo, not just apps/web.
- There are no native or postinstall steps for the web app. `prepare: husky` only installs git hooks. The ghostty wasm is committed and CI-verified; Zig is needed only for `build:wasm`.
- TypeScript 7 `tsc -b`, oxlint and oxfmt are needed only for the checks.

## 7. Agent status sidebar

- It comes purely from hc. The `events.subscribe` snapshot and events give each terminal's `status.state`, which holds the OSC 7501 words.
- `agentStatus()` maps working/blocked/error/done/idle (`apps/web/src/workspace/attention.ts:12-34`).
- `sidebar-model.ts:39-65` groups them into Pinned / Needs you / Working / Idle / Done, drawn as an agent tree (`agent-tree.ts`).
- Architecture decision D23 says "OSC 7501 words from the core only".
- It works with no host or relay. `offline` and `unknown` come from hc `machine.list` reach.

## 8. Features for a laptop user

- **Terminals and splits**: the libghostty-vt wasm with the `@wterm/dom` DOM renderer. Splits and stacks come from the `herdr-app` layout tree. There are tabs, spaces, a command palette, find, Kitty graphics, and pane drag-to-swap. All of these run on hc alone.
- **Agents sidebar**: yes (section 7). There is also a todo-progress reader.
- **Approvals**: yes, as a card UI, not a chat.
  - `approval/approval-overlay.tsx` shows a card under a terminal whose agent waits.
  - It reads the screen through `terminal.read` and the Claude Code and Codex prompt parsers (`packages/protocol/src/approval-screen.ts:7-20`, `approval-claude*.ts`, `approval-codex*.ts`).
  - It answers with `terminal.keys`. Other agents get a "waiting keys" strip.
  - **There is no chat or conversation view.** "chat" appears only in incidental UI text.
- **File viewing**:
  - A Files tree (`files/`) and a viewer for text, images and PDF (`viewer/`, pdf.js).
  - A Changes tab that shows git diffs (`changes/`).
  - All of this works over hc `machine.exec` and `file.read` (`viewer/read-file.ts:20,30`; `files/read-folder.ts:15`; `changes/read-changes.ts:22`). It is hc-only, with no host.
- **Notifications**:
  - Browser notifications use Web Push via the host and a push service (`push/`, `sw.ts:84,108`). That needs the host and an http(s) service worker, so it is **not available in an IWA as is**.
  - Desktop notices are driven by hc events (`push/desktop-notices.ts`) but displayed through a duck-typed `window.doriface` bridge (`push/notice-bridge.ts:57-77`: `noticesSupported`, `noticePermission`, `showNotice`, `onNoticeClick`).
  - An IWA could set that object with `Notification`-API shims. Setting it without `startLocalHost` does not switch the app into desktop mode (`desktop/bridge.ts:245-249`).
- **Other features**:
  - Voice dictation through Soniox (opt-in).
  - The browser pane is Electron-only (`browser/browser-pane.tsx`, a native view).
  - Mesh vault, pairing and devices need the relay and host.
  - Program resume after a machine restart needs the host (OSC 7577).

## 9. License

- `LICENSE` is the GNU AGPL v3 text (662 lines).
- Every package says `"license": "AGPL-3.0-only"`: root `package.json:4`, `packages/client/package.json`, `apps/web/package.json`. README L329-331 says "AGPL-3.0".
- Third-party notices that must be carried:
  - `packages/ghostty-wasm/NOTICE`: Ghostty, MIT; the wasm is built from v1.4.0 plus patches.
  - `packages/ui/NOTICE` and `NOTICES.md`: iTerm2-Color-Schemes palettes, MIT.
  - `packages/ui/src/styles/fonts/NOTICE-symbols-nerd-font-glyphs.txt`.
  - `packages/protocol/schema/NOTICE`.
- `@wterm/*` is Apache-2.0.
- No CLA and no trademark text in README or CONTRIBUTING.
- A derived IWA client would be AGPL-3.0-only. Because of section 13, if it is served or distributed to others, its source must be offered.

## 10. Maturity

- **Age and pace**:
  - The repo was created 2026-11-03. The first commit is 2026-11-03 and HEAD is 2026-12-01, with 2,136 commits in four weeks: about 786 in the first week, then about 270, 64 and 198.
  - Nearly all commits are by one author (2,134 of 2,136, plus 2 dependabot). The output looks heavily agent-driven: long issue titles, issue numbers above 3,000 in a month.
- **Releases**: 34 tags. The latest is v0.1.32 (2026-12-01), with v0.1.27 to v0.1.32 between 11-29 and 12-01. Still 0.1.x.
- **GitHub**: 66 stars. 346 open issues (339 by the owner) and 51 open PRs.
- **Web-client stability issues** (open, selected):
  - #3235: terminal scrolls into blank space and stops following output.
  - #2765: keystrokes 1-5 s late over the relay from a Windows/Chrome client.
  - #2532: phone reconnect throws you out of the terminal.
  - #2841: pty lags the grid after a resize.
  - #2646: the 10 s machine read re-renders the whole workspace.
  - #2442: a split doc.set is dropped in the e2e harness.
  - Many e2e flakes under load (#2842, #2891, #3000, #3004).
- **packages/client tests**: 11 test files, 73 test cases, 1,342 lines. They cover call, connection, event-feed, terminal-stream (credit), rtt, silent-link, first-paint, deadline and errors, plus one real-hc integration test over `ProcessLink`.
- **apps/web tests**: 358 unit test files and 446 Playwright e2e specs against a real hc. CI runs these on every PR (architecture.md section 14).
- I did not run any tests here; the permission system declined the test run. Counts are static.

## Bottom line

`packages/client` with a custom SSH-exec ByteLink is a natural fit. The protocol was designed for `hc connect` over stdio, and the hello reader already tolerates ssh banners. A minimal SSH entry is a mode branch in `connect.ts` plus settings and UI, about 4-6 files plus a new link. One hub hc using `machine.add` gives multiple machines for free.

The IWA blockers are small:
- three `innerHTML=""` in the wterm patch;
- a Trusted Types policy for the Worker and pdf.js worker URLs;
- a notification shim on `window.doriface`;
- manifest and bundle packaging.

The real costs:
- an SSH implementation in the browser, with key storage;
- a 62k-line, fast-moving, single-author web app (636 non-test source files) that you would track or fork;
- the AGPL.
