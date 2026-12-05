// The mod patches (patches/herdr-app, scripts/herdr-app-defaults.mjs): each
// applies to herdr-app's defaults, on a copy, and makes only its change.

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchedDefaults, patches } from "../../scripts/herdr-app-defaults.mjs";

const UPSTREAM = new URL("../../upstream/herdr-app/defaults/", import.meta.url).pathname;

test("the patches apply to a copy and leave the submodule as it is", () => {
  expect(patches()).toEqual([
    "0001-sheet-side-no-this-computer.patch", "0002-search-key-name.patch", "0003-device-key-line.patch",
    "0004-frames-search-key-name.patch", "0005-frames-no-this-computer.patch", "0006-frames-device-key-line.patch",
    "0007-settings-ssh-config.patch", "0008-settings-own-updates.patch", "0009-frames-no-feedback-telemetry.patch",
    "0010-welcome-main-layout-only.patch", "0011-welcome-no-own-computer.patch",
  ]);
  const out = mkdtempSync(join(tmpdir(), "herdr-app-"));
  try {
    const dir = patchedDefaults(out);
    const read = (base: string, p: string) => readFileSync(join(base, p), "utf8");
    // Deviation 2: no "This computer" group, row or footer label.
    expect(read(UPSTREAM, "mods/sheet-side/spaces.js")).toContain("[null, ...remote]");
    expect(read(dir, "mods/sheet-side/spaces.js")).not.toContain("[null, ...remote]");
    expect(read(dir, "mods/sheet-side/menus.js")).not.toContain("new Map([[null, null]])");
    expect(read(dir, "mods/sheet-side/main.js")).toContain('machine ?? "Machines"');
    // Deviation 13: the platform key is Search.
    for (const m of ["help/main.js", "new-menu/main.js", "menu/main.js", "sheet-side/menus.js"]) {
      expect(read(UPSTREAM, `mods/${m}`)).toContain('platform: "Super"');
      expect(read(dir, `mods/${m}`)).toContain('platform: "Search"');
      expect(read(dir, `mods/${m}`)).not.toContain('platform: "Super"');
    }
    // Deviation 3: a machine that refuses the key shows the device key's line and Try again, in the sidebar and the toast.
    expect(read(UPSTREAM, "mods/sheet-side/spaces.js")).toContain("hc machine login ${m}");
    const side = read(dir, "mods/sheet-side/spaces.js");
    expect(side).toContain("doesn't accept this app's key: add to ~/.ssh/authorized_keys there");
    expect(side).toContain("machine-login-retry-");
    expect(side).toContain("/.ssh/id_ed25519.pub");
    const toast = read(dir, "mods/toast/main.js");
    expect(toast).toContain("toast-login-retry");
    expect(read(UPSTREAM, "mods/toast/main.js")).not.toContain("toast-login-retry");
    // The frames (0004 to 0011).
    const settings = read(dir, "frame/settings/main.js");
    const welcome = read(dir, "frame/welcome/main.js");
    const whatsnew = read(dir, "frame/whatsnew/main.js");
    // 13: Search in the palette and the welcome.
    for (const f of ["frame/palette/main.js", "frame/welcome/main.js"]) {
      expect(read(UPSTREAM, f)).toContain('platform: "Super"');
      expect(read(dir, f)).toContain('platform: "Search"');
    }
    // 2: no This computer row in Settings or the welcome.
    expect(read(UPSTREAM, "frame/settings/main.js")).toContain('"This computer"');
    expect(settings).not.toContain('"This computer"');
    expect(welcome).not.toContain('"This computer"');
    // 3: the device key's line and Try again in Settings and the welcome.
    for (const [text, retry] of [[settings, "st-m-login-retry-"], [welcome, "w-login-retry-"]] as const) {
      expect(text).toContain("doesn't accept this app's key: add to ~/.ssh/authorized_keys there");
      expect(text).toContain("/.ssh/id_ed25519.pub");
      expect(text).toContain(retry);
      expect(text).not.toContain('"needs a login: run"');
    }
    // 4: the ssh config editor, written with the text it was read as.
    expect(settings).toContain("await writeTextFile(this.sshFile(), text, this.ssh.raw);");
    expect(settings).toContain("TextareaState.new(");
    // 6 and 10: no herdr-core group, no "build from source"; a machine updates its own hc.
    expect(read(UPSTREAM, "frame/settings/main.js")).toContain('this.group(t, "herdr-core"');
    expect(settings).not.toContain('this.group(t, "herdr-core"');
    expect(settings).not.toContain("A build from source: it updates with git");
    expect(settings).not.toContain("Copying this computer's herdr-core");
    // 11: nothing about sending.
    for (const text of [settings, welcome, whatsnew]) expect(text).not.toContain("Send feedback");
    expect(settings).not.toContain('{ id: "privacy"');
    // 14: no Herdr 98 card in the welcome.
    expect(welcome).not.toContain("Herdr 98");
    // 9 and 14: the welcome names no computer of the app's own, no herdr setup to carry over, no agent to edit mods.
    expect(read(UPSTREAM, "frame/welcome/main.js")).toContain("background program on your computer");
    expect(welcome).toContain("They run in herdr-core on the machines you add.");
    expect(welcome).not.toContain("this.comingFromHerdr(t)");
    expect(welcome).not.toContain('"Make it yours"');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
