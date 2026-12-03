# Upstream Doriterm

What this project changes in Doriterm, what it proposes upstream, and drafts
for the owner to send. Nothing here is sent without the owner (DESIGN.md,
*Following upstream*).

## Pin

`upstream/doriterm` at **v0.1.35** (`a8128449`, 2026-12-04; from v0.1.32 on
2026-12-03: `patches/0001` applies unchanged, the seams below are unchanged,
and the tests pass). The audit read `dev` at `9568c7be`.

To move the pin: check out the new tag in the submodule, run
`node scripts/build-iwa.mjs --test` (the patches must still apply), `bun test`,
`bun tests/e2e/iwa.ts`, and read the diff of `apps/web/src/connection/`,
`apps/web/src/desktop/bridge.ts`, `packages/client/src/link.ts` and
`apps/web/index.html` (build-iwa.mjs rewrites its main script tag).

## Edits to Doriterm files

| Patch | Files | What and why | Upstream |
| :--- | :--- | :--- | :--- |
| `patches/0001-web-shell-provided-hc-link.patch` | `apps/web/src/desktop/bridge.ts`, `apps/web/src/connection/connect.ts`, a new `apps/web/src/connection/shell-link.test.ts` | `window.doriface.openHcLink()`: a shell that carries hc's protocol itself hands the page a `ByteLink`, used in loopback mode in place of the WebSocket. This app's SSH link plugs in there. 27 lines and 4 tests; Doriterm's connection and desktop suites (258 tests), `tsc -b`, oxlint and `bun fmt --check` pass with it. | Draft A below |

Not edits, but built around Doriterm (no upstream change needed):

- **Trusted Types**: `app/trusted-types.js` is a default policy that admits
  only `innerHTML = ""` and same-origin script URLs. Draft B proposes
  removing the need for it.
- **Entry**: `scripts/build-iwa.mjs` swaps `index.html`'s main module for
  `app/boot.ts`, which imports Doriterm's main after setup. It depends on the
  main script tag's shape; the build fails loudly if that changes.
- **Loopback mode as the carrier's slot**: the app saves Doriterm's loopback
  settings with a placeholder URL and token, so Doriterm treats the machine
  as "this computer" (`staysOnThisComputer`). Fine for M2; a remote target
  over SSH may want its own path name upstream later (part of draft A's
  discussion).

## Proposals (drafts)

### A. Pull request: let a native shell provide the hc link

> **web: let a shell provide the hc link (`window.doriface.openHcLink`)**
>
> Embedders that reach herdr-core their own way (here: a ChromeOS Isolated
> Web App that runs SSH in the page and opens an exec channel to
> `hc connect`) can now hand the web app a `ByteLink` instead of a loopback
> WebSocket URL. In loopback mode, `connect()` asks the shell's
> `openHcLink(signal)` first; without it nothing changes. The answer is
> checked at the bridge boundary like the other `window.doriface` methods.
> This is the "implement `ByteLink` over the platform socket and reuse
> `packages/client` unchanged" path from `docs/architecture.md`, for the web
> app. Tests: `apps/web/src/connection/shell-link.test.ts`.
>
> Context: we build a ChromeOS client on Doriterm's web app with an SSH
> `ByteLink` (AGPL-3.0, credited). Happy to adjust the shape (a separate
> connection mode, a different method name) to whatever fits your plans.

Before sending: check that the change still applies to `dev`, run Doriterm's
full `bun run check`, and follow its contribution notes.

### B. Issue or pull request: Trusted Types-safe clears in `@wterm/dom`

> Under `require-trusted-types-for 'script'` (enforced for Chrome Isolated
> Web Apps), the three `innerHTML = ""` in the patched `@wterm/dom`
> (`wterm.js`, `renderer.js`) throw. `replaceChildren()` does the same
> without a Trusted Types sink. The `new Worker(url)` calls and pdf.js's
> `workerSrc` also need a policy there; a default policy that admits
> same-origin script URLs is enough.

Send only after confirming it in the IWA (M2 in native Chrome).

## Contact

Doriterm: <https://github.com/sisyphuslabs/doriterm> (Sisyphus Labs; nearly
all commits by one author). No contact made yet.
