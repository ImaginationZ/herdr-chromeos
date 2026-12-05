# The Herdr app's popups and panels, for docs/herdr-parity.md, *The window*
# and *The panels*: the same steps as tests/herdr/e2e.test.ts (the machines
# menu from the footer, the pane menu at the window's corner) and
# tests/herdr/panels.test.ts (Files, the viewer, Changes, worktree) on the
# same repository, with real git. Shots: dist/reference/nf-ref-*.png.
#   tests/reference/run.sh tests/reference/panels.sh
# The pointer positions are for herdr-app 0.1.20's main layout at 1280x800.
set -x
shot() { sleep "${2:-1}"; herdr-app shot "/out/nf-ref-$1.png"; }
: > /home/herdr/.zshrc
sh /fixtures/proj.sh /home/herdr/proj git
# The welcome's close button.
xdotool mousemove 944 127 click 1
sleep 1
# The footer's machine button, pressed as tests/herdr/e2e.test.ts does.
xdotool mousemove 46 784 click 1
shot machines-menu
herdr-app do overlay.close
herdr-app do space.new '{"folder":"/home/herdr/proj"}'
shot space 2
# The pane menu at the window's bottom-right corner.
xdotool mousemove 1250 770 click 3
shot pane-menu-corner
herdr-app do overlay.close
# Files: src, then docs, open; then src/main.js in the viewer.
xdotool mousemove 1145 27 click 1
sleep 2
xdotool mousemove 980 126 click 1
sleep 1
xdotool mousemove 980 98 click 1
shot files 2
xdotool mousemove 1010 210 click 1
shot file-view 2
# Changes: the list and the first file's diff, then main.js's.
xdotool mousemove 1222 27 click 1
shot changes-first 3
xdotool mousemove 980 126 click 1
sleep 1
xdotool mousemove 0 400
shot changes 2
# worktrees.directory, as tests/herdr/panels.test.ts sets it.
sed -i '1a\  "worktrees": { "directory": "/home/herdr/wt" },' /home/herdr/.config/herdr-app/settings.json
sleep 1
# The space's menu, from its row: New worktree, then Open worktree.
xdotool mousemove 50 91 click 3
shot space-menu 3
xdotool mousemove 126 143 click 1
shot worktree-new 2
xdotool type --delay 50 'feature/x'
xdotool key Return
sleep 4
xdotool mousemove 50 91 click 3
sleep 2
xdotool mousemove 128 174 click 1
shot worktree-open 3
xdotool key Escape
sleep 1
# The worktree's menu: Remove worktree.
xdotool mousemove 88 120 click 3
shot space-menu-worktree 3
xdotool mousemove 128 234 click 1
shot worktree-remove 2
herdr-app status
