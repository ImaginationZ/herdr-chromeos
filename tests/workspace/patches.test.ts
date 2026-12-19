// The mod patches (patches/herdr-app, scripts/herdr-app-defaults.mjs): each
// applies to herdr-app's defaults, on a copy, and makes only its change.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchedDefaults, patches } from "../../scripts/herdr-app-defaults.mjs";

const UPSTREAM = new URL("../../upstream/herdr-app/defaults/", import.meta.url).pathname;

test("the patches apply to a copy and leave the submodule as it is", () => {
  expect(patches()).toEqual([
    "0002-search-key-name.patch", "0004-frames-search-key-name.patch", "0007-settings-ssh-config.patch", "0008-settings-own-updates.patch", "0009-frames-no-feedback-telemetry.patch",
    "0010-welcome-main-layout-only.patch", "0011-welcome-this-computer-terminal-only.patch", "0012-settings-backup.patch",
    "0013-settings-network.patch", "0014-settings-notifications.patch",
  ]);
  const out = mkdtempSync(join(tmpdir(), "herdr-app-"));
  try {
    const dir = patchedDefaults(out);
    const read = (base: string, p: string) => readFileSync(join(base, p), "utf8");
    // Deviation 2: This computer is there, as herdr-app has it (its group, menu row and footer label).
    for (const m of ["mods/sheet-side/spaces.js", "mods/sheet-side/main.js"]) expect(read(dir, m)).toBe(read(UPSTREAM, m));
    expect(read(dir, "mods/sheet-side/spaces.js")).toContain("[null, ...remote]");
    expect(read(dir, "mods/sheet-side/menus.js")).toContain("new Map([[null, null]])");
    // Deviation 13: the platform key is Search.
    for (const m of ["help/main.js", "new-menu/main.js", "menu/main.js", "sheet-side/menus.js"]) {
      expect(read(UPSTREAM, `mods/${m}`)).toContain('platform: "Super"');
      expect(read(dir, `mods/${m}`)).toContain('platform: "Search"');
      expect(read(dir, `mods/${m}`)).not.toContain('platform: "Super"');
    }
    // Deviation 3 is gone: a machine that needs a login says to run `hc machine login <m>`, as herdr-app says it.
    expect(read(dir, "mods/sheet-side/spaces.js")).toContain("hc machine login ${m}");
    expect(read(dir, "mods/toast/main.js")).toBe(read(UPSTREAM, "mods/toast/main.js"));
    // The frames (0004 to 0011).
    const settings = read(dir, "frame/settings/main.js");
    // 16: Settings' Backup group, over the app's export and import.
    expect(settings).toContain("exportBackup, importBackup, ");
    expect(settings).toContain('this.group(t, "Backup"');
    // 17: Settings > Network, only with network components, over the app's network (app/network.ts).
    expect(settings).toContain("networkComponents, networkStatus, networkRun } from \"herdr\"");
    expect(settings).toContain('{ id: "network", title: "Network", icon: "network" }');
    expect(settings).toContain("if (!networkComponents().length) return SECTIONS;");
    for (const g of ['"Tailscale"', '"WireGuard"', '"Xray"']) expect(settings).toContain(`this.group(t, ${g}`);
    expect(read(dir, "frame/settings/network.svg")).toContain("lucide-globe");
    // 0014, a backport of herdr-app b0e6d7d: Settings > Alerts > Notifications.
    expect(settings).toContain('this.group(t, "Notifications"');
    expect(settings).toContain('run("app.test_notification")');
    expect(settings).toContain('else p.notifications = value;');
    expect(settings).not.toContain("A note shows in the corner either way.");
    expect(existsSync(join(UPSTREAM, "frame/settings/network.svg"))).toBe(false);
    const welcome = read(dir, "frame/welcome/main.js");
    const whatsnew = read(dir, "frame/whatsnew/main.js");
    // 13: Search in the palette and the welcome.
    for (const f of ["frame/palette/main.js", "frame/welcome/main.js"]) {
      expect(read(UPSTREAM, f)).toContain('platform: "Super"');
      expect(read(dir, f)).toContain('platform: "Search"');
    }
    // 2 and 3: This computer's row, and "needs a login: run" with `hc machine login <m>`, in Settings and the welcome, as herdr-app has them.
    for (const text of [settings, welcome]) {
      expect(text).toContain('"This computer"');
      expect(text).toContain('"needs a login: run"');
      expect(text).not.toContain("id_ed25519.pub");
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
    // 2, 9 and 14: herdr-app's words, This computer as terminal only, no herdr setup to carry over, no agent to edit mods.
    expect(welcome).toContain("background program on your computer");
    expect(read(UPSTREAM, "frame/welcome/main.js")).toContain('"This computer", "here", true');
    expect(welcome).toContain('"This computer", "terminal only", true');
    expect(welcome).not.toContain("this.comingFromHerdr(t)");
    expect(welcome).not.toContain('"Make it yours"');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
