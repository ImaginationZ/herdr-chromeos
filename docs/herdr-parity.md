# Parity with the Herdr app

What the app does compared with the Herdr app, and each deviation from it
(DESIGN.md, *The Herdr app's interface*). Nothing differs from the Herdr app
without an entry here.

Matched against herdr-app `a5b0c75000d0` and herdr-core `0b968a2f4218`
(master, 2026-12-04).

## This computer

herdr-app names this computer `null`: a space's `machine`, an entry of
`machines()`, and any call whose `on` is left out. The in-app core has no
`null` machine, so these, which only this computer can answer, are cut at the
`herdr.d.ts` layer. What each does instead is agreed with the owner before it
is built (PLAN.md, M5, 1).

| `herdr.d.ts` | On a laptop | In the app |
| --- | --- | --- |
| `pickFolder`, `pickFiles` | The system's pickers on this computer | To decide |
| `home()`, `appHome()` | This computer's folders | To decide |
| `fonts()` | This computer's font families | To decide |
| `watchFolder` | Watches a folder on this computer | To decide |
| `exec`, `readTextFile` without `on` | Runs or reads on this computer | To decide |
| `writeTextFile` (it takes no `on`) | Writes on this computer | To decide |
| `hc(args)` | Runs this computer's `hc` | The in-app core answers the commands the mods use |
| Add machine's host list | Hosts from this computer's `~/.ssh/config` | To decide (the Chromebook has no SSH config) |

`exec`, `readTextFile` and `knownAgents` with `on` naming a machine work as on
a laptop, through the in-app core.

## Mods

To fill in (PLAN.md, M5, 1): one row per mod in `defaults/mods/`, the
Settings frame (`defaults/frame/settings/`) and the layout
(`defaults/layouts/main.json`), with what it needs and whether it is ported.
