# Upstream Doriterm

What this project changes in Doriterm, what it proposes upstream, and drafts
for the owner to send. Nothing here is sent without the owner (DESIGN.md,
*Following upstream*).

## Pin

`upstream/doriterm` at **v0.1.35** (`a8128449`, 2026-12-04; from v0.1.32 on
2026-12-03, the tests passing). The audit read `dev` at `9568c7be`.

Since boot integration (2026-12-05) the app uses Doriterm's client and
terminal pieces, not its web app: `packages/client` (`HcConnection`,
`TerminalStream`), the ghostty engine pool (`@doriface/ghostty-wasm`),
the patched `@wterm/dom` renderer, and `apps/web/src/terminal/output-pacer.ts`
and `kitty-png.ts`, all imported unchanged by `src/workspace/terminal.ts`.
`scripts/app-bundle.ts` resolves `@wterm` and `@doriface` packages as
`apps/web` does, from its `node_modules`.

To move the pin: check out the new tag in the submodule, run `bun test`,
`node scripts/build-iwa.mjs --test` and `bun tests/e2e/iwa.ts`, and read the
diff of `packages/client/src/connection.ts`, `terminal-stream.ts` (the frame
kinds it knows: `src/workspace/size-control.ts` wraps its `frame`),
`apps/web/src/terminal/output-pacer.ts`, `kitty-png.ts`, `touch-wheel.ts`,
`long-press.ts` (its `longPressed`), `glyph-warmup.ts`, `scrollbar.ts`,
`links.ts` and `find.ts`, then run `bun tests/e2e/terminal.ts`.

## Edits to Doriterm files

None. `patches/0001-web-shell-provided-hc-link.patch`
(`window.doriface.openHcLink`) was removed on 2026-12-05: only `apps/web`
needed it, and the app no longer ships `apps/web`.

Not edits, but built around Doriterm (no upstream change needed):

- **Trusted Types**: `app/trusted-types.js` is a default policy that admits
  only `innerHTML = ""` and same-origin script URLs. Draft B proposes
  removing the need for it.
- **SIZE_CONTROL frames**: Doriterm's `TerminalStream` drops frame kinds it
  does not know, so `src/workspace/size-control.ts` wraps its `frame` once,
  on the prototype, to catch kind 7. Draft A proposes the hook.

## Proposals (drafts)

### A. Pull request: SIZE_CONTROL frames on `TerminalStream`

> **client: surface hc's SIZE_CONTROL frames (`onSizeControl`)**
>
> herdr-core's `size_control` attach (frame kind 7: u16 cols, u16 rows,
> flags bit 0 "this viewer leads") lets several viewers share one terminal
> without resizing it back and forth. `TerminalStream` drops kind 7 today.
> This adds `onSizeControl(listener)`, holding frames that arrive before a
> listener as the stream holds its data, and leaves every other kind as it
> is. Tests: a frame in the same chunk as the attach reply, a short payload
> ignored, a closed stream ignored.
>
> Context: we build a ChromeOS client on Doriterm's client and terminal
> (AGPL-3.0, credited), with the Herdr app's interface. Happy to adjust the
> shape to whatever fits your plans.

Before sending: check that `TerminalStream` still drops kind 7 on `dev`, run
Doriterm's full `bun run check`, and follow its contribution notes.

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
