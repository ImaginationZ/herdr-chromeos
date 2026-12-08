// A Host's ProxyCommand, of the one form the app takes (app/ssh-config.ts,
// `nc -X 5|connect -x 127.0.0.1:PORT %h %p`): the connection goes to a
// proxy on the app's own loopback, in the page, as nc would make it
// (herdrSsh.proxy, go/proxydial). The app's Xray listens there; in a build
// without it, nothing does.

import type { TcpCarrier } from "../src/carrier/carrier.ts";
import type { Proxy } from "./ssh-config.ts";

type Open = (host: string, port: number) => Promise<TcpCarrier>;

/** The carrier opener, with a Host's ProxyCommand dialed through its loopback proxy. */
export function viaProxy(open: Open): (host: string, port: number, proxy?: Proxy) => Promise<TcpCarrier> {
  return (host, port, proxy) => {
    if (!proxy) return open(host, port);
    const dial = Reflect.get(globalThis.herdrSsh ?? {}, "proxy") as ((p: Proxy, host: string, port: number) => Promise<TcpCarrier>) | undefined;
    if (!dial) return Promise.reject(new Error("this app's SSH module has no proxy dialing"));
    return dial({ kind: proxy.kind, port: proxy.port }, host, port).catch((e: unknown) => {
      throw Object.assign(new Error(`cannot reach ${host} port ${port} through ProxyCommand's ${(e as Error).message ?? e}`), { kind: "unreachable" });
    });
  };
}
