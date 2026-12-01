# Sleep, standby and battery

How the app behaves when the Chromebook sleeps or the window sits unused,
and what that costs. Read 2026-11-30 in the dev machine unless a line says it was
read on the HP Chromebook.

## Does the app keep the Chromebook awake?

Not by design. ChromeOS goes to sleep on idle unless a page holds a screen
wake lock or plays or records media.

- **Screen wake lock**: Doriterm's **Keep screen awake** setting
  (`apps/web/src/device/keep-awake.ts`) is off unless turned on.
- **Voice input**: opens the microphone and an `AudioContext` only while
  dictating, and stops the tracks and closes the context when it ends
  (`voice/microphone-capture.ts`).
- **Network**: an open SSH connection does not wake a sleeping Chromebook,
  and nothing here asks it to. While the lid is closed, the page is frozen
  and sends nothing.

To confirm on the HP Chromebook: *Owner checks*, 1 and 2.

## What the app costs while it is open

`bun tests/e2e/power.ts` (test build, Playwright's Chromium without a GPU,
30 s per state; main-thread time as a share of one core, and SSH bytes
through the relay):

| State | Main thread | Down | Up | Up messages |
| :--- | :--- | :--- | :--- | :--- |
| Visible, an idle terminal | 0.4% | 0.04 KB/s | 0.04 KB/s | 0.4/s |
| Visible, a terminal printing 100 lines/s | 28% | 10.4 KB/s | 4.7 KB/s | 92/s |
| Hidden, the same output, not released | 9.8% | 9.4 KB/s | 4.2 KB/s | 83/s |
| Hidden, after the connection is let go | 1.2% | 0 | 0 | 0 |

- **Idle costs almost nothing**: hc's heartbeat and the SSH keepalive, each
  every 15 s.
- **Output is what costs**, and it costs while hidden: every chunk is
  decrypted, parsed and acknowledged (hc's credit), whether the window shows
  or not. Chrome throttles a hidden page's timers, not its network events,
  so this part stays. A terminal opened earlier keeps streaming after
  another is selected.
- **So the app lets go of the connection after the window has been hidden
  for 10 minutes** (`app/boot.ts`, `HIDDEN_RELEASE_MS`; PLAN.md's starting
  value), and connects again when it is shown: output flows again about
  0.5 s later. The terminals keep running in hc meanwhile; nothing can be
  typed into a hidden window, so nothing is lost.
- **What is left while released** is Doriterm's own timers (a 250 ms
  reconnect banner, the 4-5 s pane and git polls), all of which a real
  hidden window throttles (to once a minute after 5 minutes hidden). An
  upstream idea: let a shell tell Doriterm it is paused, not reconnecting.
- The visible, streaming figure is high because this Chromium draws without
  a GPU; the HP Chromebook's Chrome draws with one. Battery figures must come
  from the HP Chromebook (*Owner checks*, 3).

## Waking up

`bun tests/e2e/sleep.ts` hides and freezes the page, stalls its socket for
the sleep, wakes it, and types a line at once. The line must arrive exactly
once.

| Case | What happens to the socket | Typed line arrives after waking | Times | New SSH connection |
| :--- | :--- | :--- | :--- | :--- |
| Short sleep (20 s) | Survives; held bytes are delivered late | 0.1 s | 1 | No |
| Short sleep (90 s) | Survives, but is replaced (below) | 0.1 s | 1 | Yes |
| Network changed during the sleep | Closed | 0.1 s | 1 | Yes |
| Silently dead (no reset, nothing ever arrives) | Stays open, carries nothing | 5.3 s | 1 | Yes |

Doriterm holds typed input while it proves the old link alive after a wake
(`connection/wake.ts`, *unproven links*): a live link gets it once; a dead
one is replaced and the input goes to the new link once. The silent case
waits for the app's probe (5 s) before connecting again.

A frozen page's clock keeps running in this emulation, so after 90 s the
SSH keepalive (30 s) and hc's heartbeat timeout (45 s) find the link
unproven and replace it at once; input still arrives once. A real suspend
does not run those clocks, so a short real sleep should keep its socket.
Check it on the HP Chromebook (*Owner checks*, 4).

Timers count no suspended time (Chrome's clock pauses while the Chromebook
sleeps), so a sleep does not run down the 10-minute release.

## Owner checks on the HP Chromebook

1. **Idle sleep**: on battery, with the app open and connected, leave the
   Chromebook untouched. Expected: the screen dims, turns off and the
   Chromebook sleeps at ChromeOS's usual times, as without the app.
2. **After voice input**: dictate one line, then check that the microphone
   indicator in the shelf disappears, and repeat check 1.
3. **Battery** (A/B, on battery, the same brightness, Linux running in both):
   in the dev machine, `bun tools/battery-log.ts --label "<state>" >> ~/battery.csv`,
   20 minutes each: (a) the app closed; (b) the app open, an idle terminal;
   (c) the app open, an agent working; (d) the app hidden for more than
   10 minutes. Then `bun tools/battery-log.ts --summary ~/battery.csv`.
4. **Lid closed for an hour, then opened**: how long until the terminal
   works, and whether anything typed right away arrives once. The log's gap
   also shows the charge the sleep cost.

Results go here, with the date.
