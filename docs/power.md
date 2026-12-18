# Sleep, standby and battery

How the app behaves when the Chromebook sleeps or the window sits unused,
and what that costs. Read 2026-11-30 on the dev machine unless a line says it was
read on the HP Chromebook.

## Does the app keep the Chromebook awake?

Not by design. ChromeOS goes to sleep on idle unless a page holds a screen
wake lock or plays or records media.

- **Screen wake lock**: none. Doriterm's **Keep screen awake** setting
  went with its interface (2026-12-05); herdr-app has no such setting.
- **Voice input**: none since boot integration; Doriterm's dictation went
  with its interface.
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

On the in-app core (2026-12-04, on the dev machine, one target machine; PLAN.md, M5, 2):

| State | Main thread | Down | Up | Up messages |
| :--- | :--- | :--- | :--- | :--- |
| Visible, an idle terminal | 0.5% | 0.2 KB/s | 0.07 KB/s | 0.7/s |
| Visible, a terminal printing 100 lines/s | 26% | 10.5 KB/s | 4.7 KB/s | 92/s |
| Hidden, the same output, not released | 11% | 9.7 KB/s | 4.3 KB/s | 84/s |
| Hidden, after the connections are let go | 1.6-2% | 0 | 0 | 0 |

With the ported window (2026-12-05, on the dev machine, one target machine; two spaces'
shells, one at its prompt and one printing 100 lines/s):

| State | Main thread | Down | Up | Up messages |
| :--- | :--- | :--- | :--- | :--- |
| Visible, the idle space shown | 9.4% | 9.6 KB/s | 0.5 KB/s | 5.2/s |
| Visible, the streaming space shown | 30% | 10.6 KB/s | 4.9 KB/s | 91/s |
| Hidden, the streaming space, not released | 17% | 9.5 KB/s | 4.4 KB/s | 81/s |
| Hidden, the idle space, not released | 9.5% | 9.5 KB/s | 0.6 KB/s | 5.3/s |
| Hidden, after the connection is let go | 0.6% | 0 | 0 | 0 |

The idle rows are higher than before because the other space's terminal
keeps streaming: the window kept a terminal attached while its pane was
in a tab, as herdr-app does, and its output is written to the view only
when it is drawn. The last row is from a 5 s run with
`--query '&hiddenReleaseMs=1500'`.

**Idle detach** (deviation 15, docs/herdr-parity.md): a terminal whose
pane has not been drawn for 2 minutes lets go of its stream
(`IDLE_DETACH_MS`, `src/workspace/terminal.ts`), and attaches again when
its pane is drawn. Measured 2026-12-05 on the dev machine, the same two spaces,
30 s per state; before is the build without it (`e4b6814`), after is
with `--query '&idleDetachMs=2000'`, so the streaming terminal is
detached 2 s after its space stops being shown:

| State | Main thread before | after | Down before | after | Up messages before | after |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Visible, the idle space shown | 8.0% | 3.5% | 10.1 KB/s | 0.85 KB/s | 5.2/s | 5.0/s |
| Visible, the streaming space shown | 31% | 33% | 10.5 KB/s | 10.6 KB/s | 91/s | 92/s |
| Hidden, the streaming space, not released | 15% | 14% | 9.7 KB/s | 9.9 KB/s | 83/s | 86/s |
| Hidden, the idle space, not released | 7.8% | 3.0% | 9.7 KB/s | 0.78 KB/s | 4.9/s | 4.8/s |

The streaming rows do not change: that terminal is shown, so it stays
attached. Two minutes is long enough that going back and forth between
spaces or tabs keeps the live view without a repaint, and short enough
that a terminal left printing elsewhere stops costing within a couple of
minutes; shown again, its screen comes back as after a reconnect.

**This computer's bash** (the in-app Linux, docs/in-app-linux.md):
measured 2026-12-17 on the dev machine with `--here`, 30 s per state, one
target machine added and nothing printing. The in-app Linux runs in a
worker and the SDK's threads, off the main thread, so *All processes* is
the CPU time of every browser process, as a share of one core. The last
two rows are the same window after bash exited and the in-app Linux ended
30 s later:

| State | Main thread | All processes | Down | Up |
| :--- | :--- | :--- | :--- | :--- |
| Visible, bash at its prompt | 1.0% | 2.8% | 0.12 KB/s | 0.04 KB/s |
| Hidden, bash at its prompt | 1.0% | 2.2% | 0.12 KB/s | 0.04 KB/s |
| Visible, the in-app Linux ended | 0.6% | 1.0% | 0.12 KB/s | 0.04 KB/s |
| Hidden, the in-app Linux ended | 0.6% | 1.0% | 0.12 KB/s | 0.04 KB/s |

So bash idle at its prompt costs about 0.4% of the main thread and 1.2 to
1.8% of a core in all, shown or hidden; it sends nothing. The in-app Linux
ends 30 s after This computer's last terminal ends, and then costs
nothing. The figure on the HP Chromebook is an owner check (*Owner
checks*, 3).

- **Idle costs almost nothing**: hc's heartbeat and the SSH keepalive, each
  every 15 s. On the in-app core a little more: as hc does for each
  machine it added, the core asks each machine for `server.status` every
  3 s (docs/in-app-core.md, *The supervisor*), about 0.2 KB/s down per
  machine.
- **Output is what costs**, and it costs while hidden: every chunk is
  decrypted, parsed and acknowledged (hc's credit), whether the window shows
  or not. Chrome throttles a hidden page's timers, not its network events,
  so this part stays. A terminal opened earlier keeps streaming after
  another is selected, until its pane has not been drawn for 2 minutes
  (idle detach, above).
- **So the app lets go of the connection after the window has been hidden
  for 10 minutes** (`app/boot.ts`, `HIDDEN_RELEASE_MS`; PLAN.md's starting
  value), and connects again when it is shown: output flows again about
  0.5 s later. On the in-app core, letting go means every machine's line and
  SSH connection, and the window's link to the core (`app/session.ts`,
  `release`); shown again, the lines come back first and the window's link
  waits for them (at most 6 s), then each pane's terminal reattaches. The terminals keep running in hc meanwhile; nothing can be
  typed into a hidden window, so nothing is lost. The app's tailnet device,
  when it is up, lets go too (its control and DERP WebSockets), and starts
  again with the first connection through it (`app/tailnet.ts`): about
  0.1 s from its kept state on loopback, plus control's round trips
  (docs/spike-networks.md). Running, it cost 0.06% of a core when idle there.
  WireGuard tunnels let their UDP sockets go too (`app/wireguard.ts`), so
  no keepalive or handshake goes out while hidden; the next connection
  through a tunnel opens its socket again, and its first packet does the
  handshake.
  The app's Xray never lets go: its ports are ChromeOS's proxy, which must
  keep working while the window is hidden (docs/xray.md); its idle cost
  is not measured yet.
- **What is left while released** is the window's own timers (the mods'
  polls, such as `sheet-side`'s 250 ms check, which skips work while the
  window is hidden, and its 15 s machine list), all of which a real hidden
  window throttles (to once a minute after 5 minutes hidden).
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

On the in-app core, Doriterm's link goes to the core, in the page, and
never breaks by itself, while the core drops input to a machine whose line
is down, as hc does. So on waking, the app holds what Doriterm sends while
it probes each SSH connection (`app/session.ts`, `revalidate`). If each
answers and none ended during the sleep, what was held goes on; otherwise
the app closes Doriterm's link, and Doriterm sends the input it held to its
new link once the lines are back. Measured 2026-12-04 on the dev machine (20 s
sleeps): short 0.1 s, no new socket; network changed 0.4 s; silently dead
5.1 s; each typed line arrived once.

Since boot integration (2026-12-05) the window is the herdr-app port, and
its connection to the core is `app/core-link.ts`. On waking, the window
holds typing in each pane's terminal while the app probes each SSH
connection (`ws.hold`, `app/boot.ts`). If all answer, what was held goes
to the same streams; if the app closed the window's link, the connection
opens again, each view reattaches (the core repaints its screen), and
what was held goes to the new stream once. Measured on the dev machine, on a
space's shell (20 s sleeps): short 0.2 s, no new socket; network changed
0.2 s; silently dead 5.2 s; each typed line arrived once.

A frozen page's clock keeps running in this emulation, so after 90 s the
SSH keepalive (30 s) and hc's heartbeat timeout (45 s) find the link
unproven and replace it at once; input still arrives once. A real suspend
does not run those clocks, so a short real sleep should keep its socket.
Check it on the HP Chromebook (*Owner checks*, 4).

### Back before the network

`bun tests/e2e/away.ts` checks that the shown terminal shows live output
again after each way of being away: the window hidden past the release,
the page frozen (with the socket alive, silently dead, or closed), a
silently dead connection while visible, and a 70 s stall. In three of the
cases the network is not back yet when the window wakes: new connections
are refused for a few seconds, or get no answer at all for 25 s (a VPN
that is not up yet).

Before 2026-12-05 the window's connection to the core came back first in
those cases. Each view's reattach then failed with `unavailable` (the
machine's line was still down), the screen stayed blank, and nothing
attached it again, so only a restart brought it back. As in herdr-app, a
view whose stream was lost, or whose attach failed for a connection
problem, now shows `[reconnecting to core…]` and attaches again on the
first tick that the core lists its terminal as running (terminal.rs
`reattach_if_needed`). A TCP connect that gets no answer gives up after
20 s (`CONNECT_TIMEOUT_MS`, `app/machine.ts`), so the next dial starts a
new one. Before that limit, every dial of the machine joined the first
connect, which could wait for minutes.

Measured 2026-12-05 on the dev machine: the time to live output from waking,
or, where the network is late, from its return. Before is the build
without these changes (`37cc8c7`); "never" means nothing within 90 s,
with the view blank and its machine's line up again.

| Case | Before | After |
| :--- | :--- | :--- |
| Hidden past the release | 0.8-1.8 s | 0.8-1.8 s |
| The same, connections refused for 3 s | never | 1.3 s |
| The same, connects unanswered for 25 s | never | 2.1 s |
| Frozen 5 s | 1.0 s | 1.0 s |
| Frozen 20 s, the socket silently dead | 1.0 s | 1.0 s |
| The same, connections refused for 8 s | never | 8.2 s |
| Frozen, the network changed, connections refused for 3 s | never | 1.5 s |
| Visible, the socket silently dead | 45 s | 44 s |
| Visible, a 70 s stall | 1.6 s | 0.8 s |

After a longer outage the machine's line comes back at its next redial,
which backs off as hc's does (0.25 s, doubling, at most 30 s;
docs/in-app-core.md), hence the 8 s case. The silently dead socket is
found by hc's heartbeat timeout (45 s).

### The tailnet after a sleep

Seen on the Pixelbook Go (Tailscale variant, 0.8.2) on 2026-12-11: after a
night's sleep, the terminals on a tailnet machine showed
`[reconnecting to core…]` for 5 minutes, and Tailscale's control stayed
offline for 20. The device reconnected DERP on waking, but that connection
carried nothing until a new one 5 minutes later, and control kept using its
dead connection.

Tailscale in a page cannot tell such a connection from a quiet one: a
browser WebSocket has no TCP keepalive, and js has no link-change events,
which is how tailscaled finds out on a laptop. So the app now:

- Gives up on the fetch of control's key after 10 s (`patches/tailscale/0003`).
- Gives control's connection HTTP/2 pings
  (`patches/tailscale/0002-ts2021-http2-health-checks-js.patch`): after 15 s
  with nothing received, a ping; no answer within 10 s closes it, and the
  next request opens a new one.
- Makes the node's paths anew (new UDP sockets and DERP connections, every
  peer's path found again; `go/tailnet`, `refresh`) on the `resume` and
  `online` events, when a connection did not survive the wake, and when a
  dial gets no answer within 6 s; that dial then tries again for the rest of
  its time.

`bun tests/e2e/tailnet-sleep.ts` makes the test tailnet's DERP and control
connections and the page's UDP silently dead (`go/cmd/testtailnet`'s
`stall`), then types a line on the tailnet's peer every 5 s until one's
output shows. Measured 2026-12-11 on the dev machine; "never" means nothing within
150 s:

| Case | Before | After |
| :--- | :--- | :--- |
| Visible, the connections silently dead | never | 51-61 s |
| Frozen 5 s, the connections dying meanwhile | not measured | 5.4 s |
| The connections silently dead, then the app reloaded | never | 4.8 s |

Before, the second case did not run: after the first, the app could not
reach the peer even when reloaded. The reload case was added on 2026-12-13
and measured then; its "before" is 0.8.3. A reloaded page's fetch of
control's key (`/key`) went out on Chrome's pooled HTTP/1.1 connection to
control, dead like the others, and waited for minutes, so the login never
started, the tailnet did not know `tailpeer` after 15 s, and the dial
went to the relay, which refused it (403).
`patches/tailscale/0003-controlclient-key-fetch-timeout-js.patch` gives
that fetch 10 s in js; the browser drops the connection it gave up on, and
the login's retry opens a new one. The test's login server speaks
HTTP/1.1; Tailscale's own speaks HTTP/2 over HTTPS, where the same case is
not tested. In
the visible case, the SSH connection's death is found by hc's heartbeat
timeout (45 s), as on a socket that is not on the tailnet; the dial that
follows waits the 6 s, then gets through on new paths.

Timers count no suspended time (Chrome's clock pauses while the Chromebook
sleeps), so a sleep does not run down the 10-minute release.

## Owner checks on the HP Chromebook

1. **Idle sleep**: on battery, with the app open and connected, leave the
   Chromebook untouched. Expected: the screen dims, turns off and the
   Chromebook sleeps at ChromeOS's usual times, as without the app.
2. **After voice input**: dictate one line, then check that the microphone
   indicator in the shelf disappears, and repeat check 1.
3. **Battery** (A/B, on battery, the same brightness, Linux running in both):
   in the Chromebook's Linux, `bun tools/battery-log.ts --label "<state>" >> ~/battery.csv`,
   20 minutes each: (a) the app closed; (b) the app open, an idle terminal;
   (c) the app open, an agent working; (d) the app hidden for more than
   10 minutes; (e) the app open, one of This computer's terminals at
   bash's prompt. Then `bun tools/battery-log.ts --summary ~/battery.csv`.
4. **Lid closed for an hour, then opened**: how long until the terminal
   works, and whether anything typed right away arrives once. The log's gap
   also shows the charge the sleep cost.
5. **What Linux costs.** This tests the design's premise that running
   without Linux saves battery (it does: results below, 2026-12-04). It is
   measured on the ChromeOS side, since
   `battery-log.ts` runs inside Linux and stops with it (and so does any
   agent session there).

   **Every round**: on battery, starting at 80% or less, Android apps and
   spare tabs closed. Switch the state, wait 3 minutes, then in crosh
   (Ctrl+Alt+T) run `battery_test 600` and leave the Chromebook untouched
   for the 10 minutes, lid open (a closed lid sleeps it, and a sleeping
   Chromebook suspends Linux too). Record the percentage used. Afterwards,
   look in the notification center: if a notification arrived or the
   screen woke, discard the round and run it again. Leave Google Play on:
   turning it off deletes every Android app and its data.

   **Rounds A and B** (Linux in the background), in the order A, B, A, B, A, B:
   - Screen off but awake: press brightness down to the bottom, which turns
     the backlight off without sleeping. The screen is the largest and
     noisiest load, and the difference sought is in watts, which the
     screen does not change.
   - Airplane mode and Do not disturb on, so Android's push messages and
     Chrome's sync do not wake anything. The app is closed.
   - **A, Linux shut down**: right-click Terminal in the shelf, **Shut down
     Linux**.
   - **B, Linux running**: open Terminal to start Linux, then close its
     window. Its usual services (`herdr-core`, `ovis-server`) run; no
     agent, since this project runs agents on target machines.

   **Rounds C1 and C2** (optional: a Linux terminal compared with the app;
   A and B alone settle the premise), another day if need be, again from
   80%:
   - Screen on, automatic brightness off, one fixed brightness. Network
     on, Do not disturb on, notifications off for Android apps that send
     them (Settings, Apps, Manage your apps).
   - The output comes from another target machine, not the Chromebook's own Linux, which
     C2 shuts down: there, `while :; do date; sleep 0.01; done`.
   - **C1**: Linux running, that terminal followed over SSH in a Linux
     terminal window.
   - **C2**: Linux shut down, the same terminal followed in the app.

   **Working it out**: the battery holds about 43 Wh (5.6 Ah at a
   nominal 7.7 V; crosh reports its health as 84%), so watts = percentage
   used / 100 x 43 x 6. A 60-second trial on 2026-12-04, screen on and
   Linux running, used 0.25%: about 6.5 W. `battery_test` reports the
   charge to 0.01% (its `cros_ec` permission errors are harmless), about
   0.25 W over 10 minutes; three of each average out the gauge's noise. B minus A is what an idle
   Linux costs; compare it with the Chromebook's usual draw with the screen
   on (about 8-10 W). Under 5% of that: drop battery as the reason and
   argue memory and fewer parts instead. Over 10%: the premise holds;
   restore the claim with the figure. If B minus A is smaller than the
   spread between the A rounds, Linux's cost cannot be told apart.
   C2 against C1 compares the app with the alternative it replaces
   (DESIGN.md, *Alternatives*).

   Seen in the Chromebook's Linux on 2026-12-03, not a measurement: CPU 97% idle,
   `herdr-core` averaging about 2% of a core over 3.6 days, the whole
   Chromebook drawing about 10.6 W with the screen on and agents running.

Results go here, with the date.

**5, 2026-12-04**: an idle Linux costs about 1.6 W (1.59 W shut down,
3.21 W running, the screen off), about a quarter of the 6.5 W with the
screen on: the premise holds.
