// herdr-core's addr.rs (32-75), machines.rs (660-695) and events.rs (286-335) tests, ported.

import { describe, expect, test } from "bun:test";
import { address, checkName, cleanName, idShaped, local, parseId } from "../../src/core/addr.ts";
import { Filter } from "../../src/core/events.ts";
import { checkTarget, classify, defaultName, sshTarget } from "../../src/core/machines.ts";

const kind = (f: () => unknown) => {
  try {
    f();
  } catch (e: any) {
    return e.kind;
  }
  return undefined;
};

describe("addr.rs", () => {
  test("names need no quoting anywhere", () => {
    for (const good of ["rohan", "can-desktop", "w_2.b", "1.2.3.4", "tmp", "tty", "t3po", "t0", "a".repeat(32)]) expect(kind(() => checkName(good))).toBeUndefined();
    for (const bad of ["", "Rohan", "a b", "a/b", "-x", ".x", "t7", "t1b", "t9zzzzzzzzzz", "café", "$x", "a".repeat(33)]) expect(kind(() => checkName(bad))).toBe("invalid_params");
    expect(cleanName("Can's MacBook Pro")).toBe("can-s-macbook-pro");
    expect(cleanName("--")).toBe("local");
  });

  test("local, remote and self addresses", () => {
    expect(local("t7", "abc", "box")).toBe("t7");
    expect(local("reviewer", "abc", "box")).toBe("reviewer");
    expect(local("box/t7", "abc", "box")).toBe("t7");
    expect(local("abc/t7", "abc", "box")).toBe("t7");
    expect(kind(() => local("other/t7", "abc", "box"))).toBe("machine_unknown");
    for (const bad of ["", "/t7", "box/", "a/b/c"]) expect(kind(() => local(bad, "abc", "box"))).toBe("invalid_params");
  });

  test("terminal ids count t1..t9, t10..t9z, t100..", () => {
    for (const [n, a] of [
      [1, "t1"],
      [9, "t9"],
      [10, "t10"],
      [19, "t19"],
      [20, "t1b"],
      [39, "t1z"],
      [279, "t9z"],
      [280, "t100"],
    ] as const) {
      expect(address(n)).toBe(a);
      expect(parseId(a)).toBe(n);
    }
    expect(idShaped("t0")).toBe(false);
    expect(parseId("x/t3")).toBeUndefined();
    expect(parseId("t3a")).toBeUndefined();
  });
});

describe("machines.rs", () => {
  test("a name comes from the target host", () => {
    const name = (t: string) => defaultName(t, () => false);
    expect(name("rohan")).toBe("rohan");
    expect(name("can@Rohan.lan")).toBe("rohan");
    expect(name("ssh://can@rohan:2222")).toBe("rohan");
    expect(sshTarget("can@10.0.0.7:4396")).toBe("ssh://can@10.0.0.7:4396");
    expect(sshTarget("rohan:2222")).toBe("ssh://rohan:2222");
    for (const same of ["rohan", "can@rohan", "ssh://can@rohan:2222", "can@fe80::1", "[::1]:22x", "can@rohan:"]) expect(sshTarget(same)).toBe(same);
    expect(name("root@10.0.0.7")).toBe("10.0.0.7");
    expect(name("[::1]")).toBeUndefined();
    expect(name(`${"a".repeat(31)}-extra.example.com`)).toBe("a".repeat(31));
    expect(defaultName("rohan", (n) => n === "rohan")).toBe("rohan-2");
    expect(kind(() => checkTarget("-oProxyCommand=x"))).toBe("invalid_params");
    expect(kind(() => checkTarget("a b"))).toBe("invalid_params");
  });

  test("id-shaped hosts get a free name", () => {
    for (const host of ["t440s", "t14", `t1${"b".repeat(30)}`]) {
      const cut = host.slice(0, Math.min(host.length, 30));
      expect(defaultName(host, () => false)).toBe(`${cut}-2`);
      expect(defaultName(host, (n) => n.endsWith("-2"))).toBe(`${cut}-3`);
    }
    expect(defaultName("t14!", () => false)).toBeUndefined();
  });

  test("a failed dial is classified as hc reads ssh's stderr", () => {
    expect(classify("x", new Error("Permission denied (publickey).")).kind).toBe("needs_login");
    expect(classify("x", new Error("ssh: handshake failed: ssh: unable to authenticate, attempted methods [none publickey]")).kind).toBe("needs_login");
    expect(classify("x", new Error("hc connect exited with status 127")).kind).toBe("hc_missing");
    expect(classify("x", Object.assign(new Error("whatever"), { kind: "needs_login" })).kind).toBe("needs_login");
    const u = classify("x", new Error("dial tcp: connection refused"));
    expect([u.kind, u.message]).toEqual(["unreachable", "cannot reach x: dial tcp: connection refused"]);
    expect(classify("x", undefined).message).toBe("cannot reach x: the connection closed");
  });
});

describe("events.rs", () => {
  const filter = (docs: string[], terminal?: string) => new Filter({ docs, terminal });

  test("a document subscriber hears the names it named", () => {
    const f = filter(["app", "job.*"]);
    expect(f.wantsDoc("app")).toBe(true);
    expect(f.wantsDoc("app2")).toBe(false);
    expect(f.wantsDoc("job.7")).toBe(true);
    expect(f.wantsDoc("job.")).toBe(true);
    expect(f.wantsDoc("jobs")).toBe(false);
  });

  test("no names means every document unless a terminal is selected", () => {
    expect(filter([]).wantsDoc("anything")).toBe(true);
    expect(filter([], "t7").wantsDoc("anything")).toBe(false);
    expect(filter(["app"], "t7").wantsDoc("app")).toBe(true);
  });

  test("naming documents alone asks for documents alone", () => {
    expect(filter(["app"]).wantsTerminals()).toBe(false);
    expect(filter(["app"], "t7").wantsTerminals()).toBe(true);
    expect(filter([], "t7").wantsTerminals()).toBe(true);
    expect(filter([], "t7").wantsDoc("app")).toBe(false);
    expect(filter([]).wantsTerminals() && filter([]).wantsDoc("app")).toBe(true);
  });

  test("a document reader cares about a lost stream", () => {
    expect(filter([]).wantsDocuments()).toBe(true);
    expect(filter([], "t7").wantsDocuments()).toBe(false);
    expect(filter(["app"], "t7").wantsDocuments()).toBe(true);
  });

  test("a record matches by address, parent and every label", () => {
    const f = new Filter({ terminal: "m/t1", labels: { role: "dev" } });
    expect(f.matches({ address: "m/t1", labels: { role: "dev", x: "y" } })).toBe(true);
    expect(f.matches({ address: "m/t1", labels: { role: "ops" } })).toBe(false);
    expect(f.matches({ address: "m/t1", labels: null })).toBe(false);
    expect(new Filter({ childrenOf: "m/t3" }).matches({ address: "m/t4", parent: "m/t3" })).toBe(true);
  });
});
