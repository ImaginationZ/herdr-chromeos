# Test inputs from the Herdr app

`home/` holds files copied unchanged from herdr-app (`herdrdev/herdr-app`)
at commit `a5b0c75000d0`, `defaults/`, laid out as the app's home folder so
paths such as `mods/pane/close.svg` resolve as they do there:

- `mods/confirm/`, `mods/sheet-tabs/`: the two mods the spike runs.
- The SVGs those mods draw from other mods' folders, three program icons, the
  `atom-one-dark` theme and `layouts/main.json`.

herdr-app is licensed under the Apache License 2.0
([LICENSE-herdr-app](LICENSE-herdr-app)). The icons carry their own
notices (`home/icons/LICENSES.md`, `LICENSE-Lucide.txt`,
`LICENSE-LobeHub.txt`). `mods.test.ts` checks that these files still match
the herdr-app checkout named by `HERDR_APP`, when it is there.
