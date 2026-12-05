// The fixed model the fake herdr module serves: two machines, three spaces,
// tabs with an agent working, one blocked, one done, and Neovim painting its
// own background (PaneInfo.program_background). Shapes from herdr.d.ts.

const program = {
  claude: { key: "claude", name: "Claude Code", icon: "icons/claude.svg", tint: false, tile: "#1c1d21", color: "#ffffff", shell: false, agent: true },
  codex: { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false, tile: "#1c1d21", color: "#ffffff", shell: false, agent: true },
  nvim: { key: "nvim", name: "Neovim", icon: "icons/nvim.svg", tint: true, tile: "#57a143", color: "#ffffff", shell: false, agent: false },
  shell: { key: "shell", name: "zsh", icon: "icons/shell.svg", tint: true, tile: "#16241a", color: "#4ec95f", shell: true, agent: false },
};

const tab = (id, index, name, named, status = null, active = false) => ({
  id, index, name, named, active, status, panes: 1, zoomed: false, settled: false,
  settled_at: null, changed_at: null, working_since: null,
});

const pane = (tabId, terminal, prog, title, extra = {}) => ({
  pane: `${tabId}-p1`, terminal, tab: tabId, title, name: null, cwd: "~/Projects/herdr-chromeos", branch: "mods-spike",
  status: prog.agent ? extra.status ?? "idle" : null, app: prog.agent ? prog.key : null, program: prog,
  focused: false, zoomed: false, movable: false, scroll: null, program_background: null, ...extra,
});

export function makeModel({ layout, theme }) {
  return {
    machines: [{ name: "crosbox", layout: "ready" }, { name: "devbox", layout: "ready" }],
    spaces: [
      {
        id: "crosbox/s1", index: 1, name: "herdr-chromeos", named: true, folder: "~/Projects/herdr-chromeos",
        machine: "crosbox", branch: "mods-spike", active: true, status: "blocked",
        tabs: [
          tab("crosbox/t1", 1, "1", false, "working", true),
          tab("crosbox/t2", 2, "2", false),
          tab("crosbox/t3", 3, "logs", true, "done"),
          tab("crosbox/t4", 4, "4", false, "blocked"),
        ],
      },
      {
        id: "devbox/s2", index: 2, name: "fleet", named: true, folder: "~/Projects/fleet", machine: "devbox",
        branch: "main", active: false, status: null,
        tabs: [tab("devbox/t5", 1, "1", false, null, true), tab("devbox/t6", 2, "2", false)],
      },
      {
        id: "devbox/s3", index: 3, name: "notes", named: true, folder: "~/notes", machine: "devbox",
        branch: null, active: false, status: null, tabs: [tab("devbox/t7", 1, "1", false, null, true)],
      },
    ],
    panes: [
      pane("crosbox/t1", "crosbox/w1", program.claude, "✳ Port the sheet tabs to the DOM", { status: "working", focused: true }),
      pane("crosbox/t2", "crosbox/w2", program.nvim, "main.js (~/Projects/herdr-chromeos/src/kit) - NVIM", { program_background: "#f3f1e8" }),
      pane("crosbox/t3", "crosbox/w3", program.shell, "~/Projects/herdr-chromeos"),
      pane("crosbox/t4", "crosbox/w4", program.codex, "codex", { status: "blocked" }),
      pane("devbox/t5", "devbox/w5", program.shell, "~/Projects/fleet"),
      pane("devbox/t6", "devbox/w6", program.claude, "✳ Claude Code", { status: "idle" }),
      pane("devbox/t7", "devbox/w7", program.nvim, "notes.md - NVIM"),
    ],
    layout,
    layoutOptions: { pane_gaps: "off", sidebar_button: "rail", space_marks: "color", helpers: "show" },
    shared: { layout: "main" },
    window: { platform: "linux", titlebar: "none", buttons: false, maximized: false, fullscreen: false, active: true, visible: true },
    settings: { zoom: 1 },
    theme,
  };
}
