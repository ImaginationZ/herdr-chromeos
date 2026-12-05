# Glossary

Terms this project uses, chosen as fleet's `TERMINOLOGY.md` says.

- **App's home**: the files the app keeps as a home of its own, under
  `/home/herdr-chromeos` in IndexedDB: `~/.ssh/config`, `~/.ssh/known_hosts`
  and the device key's two files ([ssh-home.md](ssh-home.md)). It is what
  `home()` gives mods. Avoid *virtual filesystem* and *this computer's
  home*: the app has no computer of its own (*This computer*).
- **Deviation**: a way the app differs from the Herdr app on purpose, listed
  in [herdr-parity.md](herdr-parity.md). Avoid *difference* or *gap* for
  one that is agreed.
- **Device key**: the Ed25519 key the app makes on the Chromebook and keeps
  as a non-extractable WebCrypto key (DESIGN.md, *Credentials*).
- **In-app core**: the part of hc (herdr-core) that the app runs itself: it
  adds machines, holds an SSH connection to each and routes calls by
  `machine/…`, and runs no terminals (the owner, 2026-12-04). It stands in
  for a laptop's own core. Avoid *mini hc* and *hub*, except for a real hc
  that adds other machines.
- **Pin**: a host key kept by its fingerprint only, as 0.3.0 and version 2
  kept them before `~/.ssh/known_hosts`. On an update each becomes a *pin
  line*, a comment to ssh, until its next connection writes the key
  ([ssh-home.md](ssh-home.md), *Updates*). Use *host key* or *known_hosts
  line* for what the file holds now. Doriterm's pinned tabs and a pinned
  submodule commit are other meanings: qualify them.
- **Port**: a Herdr app mod rewritten for the DOM, its logic kept in the
  mod's structure, matched to a recorded herdr-app commit.
- **Target machine**: a machine whose terminals the app shows. It runs sshd
  and hc, and nothing else for this app.
- **This computer**: the machine the Herdr app runs on, `null` in
  herdr-app's API. The app has none (herdr-parity.md, *This computer*).
