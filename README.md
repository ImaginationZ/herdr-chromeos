# Herdr on ChromeOS

An installable ChromeOS client for the terminals and coding agents that
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) runs on several
machines. The planned client is
[Doriterm](https://github.com/sisyphuslabs/doriterm)'s web client, packaged as
an Isolated Web App, with an SSH transport in place of Doriterm's relay.
Doriterm was chosen over Ovis after tests in the dev machine (2026-11-30;
[DESIGN.md](DESIGN.md), *Why Doriterm*). The
Chromebook holds the SSH keys and connects to each machine directly. The app uses ChromeOS's own browser and runs without Linux
or Android on the Chromebook, which saves battery.

- [Design](DESIGN.md)
- [Execution plan](PLAN.md)

The first milestone is to validate a signed app and Direct Sockets in native
Chrome on the HP Elite HP Chromebook. The Pixelbook Go is the eventual daily-use
target. This repository currently contains the design.

## Credit and license

The client's interface and its hc protocol code are Doriterm's, by Sisyphus
Labs, used under the GNU Affero General Public License v3.0. This project is a
derivative of it and is licensed under the same terms ([LICENSE](LICENSE)).
Doriterm's own copyright notices stay in its code, and changes made here are
marked. Generally useful changes, such as the SSH `ByteLink`, are proposed
upstream.

It replaces an earlier design built on Ovis, `ImaginationZ/ovis-chromeos`.
