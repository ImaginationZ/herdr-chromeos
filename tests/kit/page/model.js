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
    machines: [{ name: "laptop", layout: "ready" }, { name: "server", layout: "ready" }],
    spaces: [
      {
        id: "laptop/s1", index: 1, name: "herdr-chromeos", named: true, folder: "~/Projects/herdr-chromeos",
        machine: "laptop", branch: "mods-spike", active: true, status: "blocked",
        tabs: [
          tab("laptop/t1", 1, "1", false, "working", true),
          tab("laptop/t2", 2, "2", false),
          tab("laptop/t3", 3, "logs", true, "done"),
          tab("laptop/t4", 4, "4", false, "blocked"),
        ],
      },
      {
        id: "server/s2", index: 2, name: "dotfiles", named: true, folder: "~/Projects/dotfiles", machine: "server",
        branch: "main", active: false, status: null,
        tabs: [tab("server/t5", 1, "1", false, null, true), tab("server/t6", 2, "2", false)],
      },
      {
        id: "server/s3", index: 3, name: "notes", named: true, folder: "~/notes", machine: "server",
        branch: null, active: false, status: null, tabs: [tab("server/t7", 1, "1", false, null, true)],
      },
    ],
    panes: [
      pane("laptop/t1", "laptop/w1", program.claude, "✳ Port the sheet tabs to the DOM", { status: "working", focused: true }),
      pane("laptop/t2", "laptop/w2", program.nvim, "main.js (~/Projects/herdr-chromeos/src/kit) - NVIM", { program_background: "#f3f1e8" }),
      pane("laptop/t3", "laptop/w3", program.shell, "~/Projects/herdr-chromeos"),
      pane("laptop/t4", "laptop/w4", program.codex, "codex", { status: "blocked" }),
      pane("server/t5", "server/w5", program.shell, "~/Projects/dotfiles"),
      pane("server/t6", "server/w6", program.claude, "✳ Claude Code", { status: "idle" }),
      pane("server/t7", "server/w7", program.nvim, "notes.md - NVIM"),
    ],
    layout,
    layoutOptions: { pane_gaps: "off", sidebar_button: "rail", space_marks: "color", helpers: "show" },
    shared: { layout: "main" },
    window: { platform: "linux", titlebar: "none", buttons: false, maximized: false, fullscreen: false, active: true, visible: true },
    settings: { zoom: 1 },
    theme,
  };
}
