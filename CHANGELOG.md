# Changelog

What each version of Herdr for ChromeOS brought, in herdr-app's format: the
app's What's new and Settings > Updates show these notes
(docs/herdr-parity.md, deviation 10; src/herdr/notes.ts). Newest first.

## [0.9.5] - 2026-12-19

### New

- **System notifications.** Settings > Alerts > Show notifications can now be System: an agent's alert and the app's other notes show in ChromeOS's notification area, also while you are in another app, and a click goes back to them. Send a test notification shows one; ChromeOS asks for permission the first time. As in the Herdr app's next version.

## [0.9.4] - 2026-12-19

### Fixed

- **The app opens about 3 s sooner.** At start the window waited until every machine had connected, about 3 s over Tailscale. It now opens at once; a machine's space shows as soon as the machine connects.

## [0.9.3] - 2026-12-19

### Fixed

- **No white page at start.** While the app starts, the window now shows the default theme's background, dark or light as ChromeOS's appearance is, in place of white.

### New

- **The start's times in the console.** The console (Ctrl+Shift+I) shows how long each step of the start took, and when This computer's bash started.

## [0.9.2] - 2026-12-18

### Fixed

- **Alert sounds.** Play in Settings > Alerts was silent, and an agent's alert made no sound. Both now play the Herdr app's own sounds when Play sounds is on. Sounds chosen in `settings.json` (`sounds.done`, `sounds.blocked`) are not played yet: the app plays its own two.
- **The badge on the shelf icon.** A mod's badge now shows on the app's icon: a number as itself, other text as a dot.

## [0.9.1] - 2026-12-18

### Fixed

- **Ctrl+C and Ctrl+D in ssh from This computer's bash.** On a machine reached with ssh, Ctrl+C did not stop a program, Ctrl+D did not end the login, and some programs saw Enter as ^M: the machine's terminal got wrong settings from this ssh. bash's ssh now sets the machine's terminal right when the session starts; a login no longer shows the machine's message of the day. `command ssh` runs ssh without this. ssh's password prompts do not work in this bash; log in with the device key.
- **Ctrl+L clears the screen in This computer's bash.**

## [0.9.0] - 2026-12-18
<!-- spotlight -->

### New

- **This computer's terminals run bash.** A terminal on This computer now runs bash with ls, cat, cp, mv, rm, mkdir, grep, less, nano, git and OpenSSH's ssh, scp, ssh-keygen and ssh-copy-id, over the app's home. The programs are Wasmer's builds for the browser, which the app runs in the window, started with the first terminal and ended 30 seconds after the last; the first terminal takes about 2 seconds to its prompt. hc, nc and the variant's network commands (tailscale, wg, wg-quick) work in bash as before. ProxyJump and ProxyCommand do not work in this ssh. Where these programs cannot start, the terminal says why and runs the app's own shell, as before.
- **Find, links and the scrollbar in a terminal.** Ctrl+Shift+F finds text in a terminal's history; Ctrl+click opens a link; the pane scrollbar, the scroll speed and copy on select follow Settings, as in the Herdr app. A finger scrolls a terminal's history.

### Fixed

- **Tailscale after a reload, in the Tailscale variant.** After the connections died during a sleep and the window was reloaded, Tailscale's login could wait for minutes and the first connection went through a relay; it now retries within 10 seconds.

## [0.8.3] - 2026-12-11

### Fixed

- **Back on the tailnet quickly after a sleep, in the Tailscale variant.** After a long sleep, a terminal on a tailnet machine could show reconnecting to core for minutes, and Tailscale could stay offline longer: the app's connections to Tailscale's relays and coordination server could be dead without a word, and nothing found out. The app now makes them anew when the Chromebook wakes, when a connection did not survive the sleep, and when a machine gives no answer within 6 seconds, and checks the coordination server's connection while it is quiet.

## [0.8.2] - 2026-12-10
<!-- spotlight -->

### New

- **tailscale ping and tailscale netcheck, in the Tailscale variant.** As the tailscale command on a laptop: tailscale ping NAME pings a device of the tailnet and shows, for each answer, whether it came directly (and from which address) or through a relay (DERP); it stops at the first direct answer. tailscale netcheck shows what the app's own connection finds of the network: whether UDP works, the addresses the internet sees for IPv4 and IPv6, and the latency to each relay region.

### Fixed

- **Direct paths over IPv6.** The app's tailnet device told its peers a wrong port for its IPv6 address on the local network, so a peer that tried that address got no answer there.

## [0.8.1] - 2026-12-07

### New

- **Tailscale goes direct, in the Tailscale variant.** The app's device now reaches a tailnet peer directly over UDP once it finds a way through the network, as Tailscale on a laptop does, and through Tailscale's relays (DERP) until then, or where no way is found. tailscale status shows each active peer's path: active; direct and the address, or active; relay and the relay's region.

### Changed

- **Smaller downloads.** Each variant's bundle holds its network code compressed: about half its former size for the base variant and about a third for the Tailscale variant, so installs and updates download faster.

## [0.8.0] - 2026-12-07

### New

- **WireGuard, in the WireGuard variant.** Put a wg-quick file in ~/.config/wireguard/NAME.conf and run wg-quick up NAME in This computer's terminal. ssh and hc machine add then reach the addresses in its AllowedIPs through the tunnel, and with DNS set, names are looked up through it too. wg show shows the tunnels, and wg genkey and wg pubkey make a key in the app. Tunnels that are up come back when the app starts, until wg-quick down.
- **Settings > Network, in the Tailscale and WireGuard variants.** Tailscale's group shows the app's device in the tailnet, with Up (a login link, or an auth key), Down and Log out. WireGuard's lists the tunnels in ~/.config/wireguard with a switch each, imports a .conf you pick, and makes a key pair, showing only its public key to copy. Both show the same device and tunnels as This computer's terminal, and follow it while the page is open. The base variant has no Network page.

### Changed

- **ProxyCommand of nc's form.** A Host in ~/.ssh/config whose ProxyCommand is nc -X 5 -x 127.0.0.1:PORT %h %p (or -X connect) now goes through that proxy on this computer. Any other ProxyCommand, which the app used to ignore, is now an error that names this form, so a connection never bypasses a proxy unseen.

## [0.7.1] - 2026-12-07

### Changed

- **update.json is the base variant's.** The release's update.json now installs the base variant, with no network tool. An app installed from update.json before 0.7.1 no longer updates: export a backup in Settings > Machines > Backup, install a variant, and import it there.

## [0.7.0] - 2026-12-07
<!-- spotlight -->

### New

- **Backups.** Settings > Machines > Backup exports your home, your device key, your machines and your layouts as plain files into a folder you pick. Import brings them into another install or variant, so no machine needs a new key line. The files are not encrypted: keep the folder as you keep SSH keys.
- **The device key is a file.** It is ~/.ssh/id_ed25519 and its .pub, as on a laptop. The key from before still gets you in where it is authorized: run ssh-copy-id <machine> in This computer's terminal for each machine, then rm ~/.ssh/id_ed25519_webcrypto to forget it.

### Changed

- **No more mount.** This computer's shell no longer mounts ChromeOS folders: mount and umount are gone.

## [0.6.0] - 2026-12-07
<!-- spotlight -->

### New

- **Tailscale, in the Tailscale variant.** In This computer's terminal, tailscale up joins the app to a tailnet as a device of its own, by a login link or an auth key. ssh and hc machine add then reach the tailnet's machines by address or MagicDNS name, and the device stays in the tailnet across reloads and updates.
- **Variants.** Herdr now comes as a base variant with no network tool and a variant per network tool, so you install only what you use. Each is an app of its own, with its own data and device key. Anyone may build another set from the source.

## [0.5.2] - 2026-12-06

### Fixed

- **Updates by themselves.** The app now names its update manifest, so Chrome looks for new versions on its own and installs one when the app's windows are closed. Before, an update came only with Update in chrome://iwa-dev.

## [0.5.1] - 2026-12-05
<!-- spotlight -->

### New

- **ChromeOS folders in This computer.** In This computer's terminal, mount /mnt/NAME picks a ChromeOS folder and puts it at /mnt/NAME. Files browses it too. mount alone lists the folders, and umount /mnt/NAME forgets one.

### Changed

- **Terminals keep their screens.** The app's core keeps each terminal's screen and its history as the Herdr app's core does, in place of replaying the last output. A terminal you come back to shows what it showed, all at once.
- This computer's spaces follow the folder its shell is in.

## [0.5.0] - 2026-12-05

### New

- **This computer, terminal only.** This computer is in the sidebar again, as in the Herdr app. Its spaces open terminals in the app's own shell, with ssh, hc machine add and login, and the files of the app's home. No agents run there.
- **Logins typed in the terminal.** hc machine add, hc machine login and ssh take a password or a code where a machine asks for one, never stored. The machine's terminals share that login for 10 minutes.
- **ssh-copy-id.** It adds this app's key to a machine's ~/.ssh/authorized_keys, so the next login asks nothing.

### Changed

- **Add machine as in Herdr.** It says to run hc machine add in a terminal; a new host key is asked there and written to ~/.ssh/known_hosts.
- **Code in Herdr's colors.** Files highlights code with the Herdr app's own highlighter.
- A terminal you have not looked at for 2 minutes lets go of its stream, and attaches again when shown.

### Fixed

- **Terminals after being away.** Terminals that went blank after the Chromebook slept attach again by themselves.
- **Space names.** A space with no name takes its terminal's folder, as in the Herdr app.
- **Menus.** A menu opens where you clicked and stays inside the window.

## [0.4.0] - 2026-12-05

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
