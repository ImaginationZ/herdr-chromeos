// Two testsshd machines (each an isolated hc behind `hc connect`), one device
// key authorized on both, and the in-app core's `openLink` over this
// project's SSH in WebAssembly: what the app does, with node:net for Direct
// Sockets.

import { appendFile } from "node:fs/promises";
import { SshByteLink } from "../../src/ssh/ssh-link.ts";
import { SshMachine } from "../../src/ssh/ssh.ts";
import type { ByteLink, OpenLink } from "../../src/core/index.ts";
import { loadWasm, nodeCarrier, splitAddress, startTestSshd, type Fixture } from "../support.ts";

export interface Machines {
  fixtures: [Fixture, Fixture];
  /** The device key: the first fixture's client key, authorized on both. */
  key: Uint8Array;
  keyPath: string;
  openLink: OpenLink;
  stop(): Promise<void>;
}

/** `ssh://127.0.0.1:N` (or `127.0.0.1:N`) to host and port. */
export function hostPort(target: string): [string, number] {
  const t = target.replace(/^ssh:\/\//, "").replace(/^[^@]*@/, "");
  return splitAddress(t);
}

export async function startMachines(): Promise<Machines> {
  await loadWasm();
  const fixtures = [await startTestSshd(), await startTestSshd()] as [Fixture, Fixture];
  const keyPath = fixtures[0].keyPath;
  const line = (await Bun.$`ssh-keygen -y -f ${keyPath}`.text()).trim();
  await appendFile(fixtures[1].authorizedKeys, `${line}\n`);
  const key = fixtures[0].key;
  const openLink: OpenLink = async (m) => {
    const [host, port] = hostPort(m.target);
    const fixture = fixtures.find((f) => f.address === `${host}:${port}`);
    const carrier = await nodeCarrier(host, port);
    const machine = await SshMachine.connect({
      carrier,
      address: `${host}:${port}`,
      user: "tester",
      privateKey: key,
      checkHostKey: async (info) => fixture !== undefined && info.fingerprint === fixture.fingerprint,
    });
    const link = await SshByteLink.open(machine);
    // One SSH connection per line: it ends with the line.
    const wrapped: ByteLink = {
      send: (b) => link.send(b),
      onData: (l) => link.onData(l),
      onClose: (l) =>
        link.onClose((e) => {
          machine.close();
          l(e);
        }),
      close: () => {
        link.close();
        setTimeout(() => machine.close(), 1000);
      },
      abort: () => {
        link.abort();
        machine.close();
      },
    };
    return wrapped;
  };
  return {
    fixtures,
    key,
    keyPath,
    openLink,
    async stop() {
      await Promise.all(fixtures.map((f) => f.stop()));
    },
  };
}
