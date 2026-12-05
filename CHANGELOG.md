# Changelog

What each version of Herdr for ChromeOS brought, in herdr-app's format: the
app's What's new and Settings > Updates show these notes
(docs/herdr-parity.md, deviation 10; src/herdr/notes.ts). Newest first.

## [0.4.0] - 2026-12-05
<!-- spotlight -->

### New

- **The Herdr app's window.** The sidebar, tabs, panes, menus, the command palette, Settings, the welcome and What's new are the Herdr app's own, and behave as they do there.
- **Add machine as in Herdr.** It lists the hosts in the app's ~/.ssh/config, and writes one for a machine you type. A new host key is shown in the page to confirm; a machine that refuses the device key shows the line to add there, and Try again.
- **Files, Changes and worktrees.** Browse a space's folder, read its files, see its git changes and commit, and start a worktree in a space of its own.
- **Settings.** Look, Machines (rename, remove, update, and the app's ~/.ssh/config), Alerts and Updates.

### Changed

- **Your machines carry over.** Each machine becomes a host in the app's ~/.ssh/config and its host key moves to ~/.ssh/known_hosts; the device key stays. Nothing is asked.
- Voice input and Keep screen awake went with the earlier interface.

## [0.3.0] - 2026-12-03

### New

- **Your own device key.** The app makes an SSH key on this device, kept by Chrome where no page can read it. Add its line to a machine's ~/.ssh/authorized_keys once.
- **Updates keep your data.** A newer version installs over this one and keeps the device key, the machines and their host keys.
- **A machine over the VPN.** A machine on ChromeOS's VPN connects as any other, with the device key.

### Fixed

- **Sharp terminal text.** The terminal no longer draws soft after a scroll (Doriterm v0.1.35).

## [0.1.0] - 2026-11-30

### New

- **Herdr's terminals in Chrome.** The app reaches a machine's herdr-core over SSH from Chrome itself, with no server in between, and shows its terminals and agents.
- **Host keys checked.** A machine's host key is shown once to confirm, then pinned; a changed key is refused.
