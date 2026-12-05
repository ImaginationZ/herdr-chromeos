# Changelog

What each version of Herdr for ChromeOS brought, in herdr-app's format: the
app's What's new and Settings > Updates show these notes
(docs/herdr-parity.md, deviation 10; src/herdr/notes.ts). Newest first.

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
