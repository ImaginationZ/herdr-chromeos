// Port of herdr-app src/hc.rs's EventLines at a5b0c75000d0: every terminal
// the event stream describes, kept as the core has them, from the
// subscribe snapshot and each event after it. Doriterm's EventFeed already
// splits lines and drops events at or below the snapshot's seq; this keeps
// the records, the seen values that went by and parent addresses.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

// deno-lint-ignore-file no-explicit-any
export const AGENT_SINCE = "agent_since";

export function statusWord(report: any): any {
  if (report && typeof report === "object" && "state" in report) return report.state;
  return typeof report === "string" ? report : null;
}

export function agentSince(record: any): number | null {
  const ms = typeof record?.[AGENT_SINCE] === "number" ? record[AGENT_SINCE] : typeof record?.status_ms === "number" ? record.status_ms : null;
  return ms !== null && ms > 0 ? ms : null;
}

export interface Pushed {
  /** A layout document changed, or events were missed: read them again. */
  docs: boolean;
  terminals: boolean;
}

export class EventLines {
  seq = 0;
  terminals: any[] = [];
  seen = new Map<string, number>();
  resynced = false;

  constructor(snapshot?: { seq?: number; terminals?: readonly unknown[] }) {
    if (snapshot) {
      this.terminals = structuredClone([...(snapshot.terminals ?? [])]);
      this.seq = snapshot.seq ?? 0;
      this.resynced = true;
    }
  }

  takeSeen(): [Map<string, number>, boolean] {
    const out: [Map<string, number>, boolean] = [this.seen, this.resynced];
    this.seen = new Map();
    this.resynced = false;
    return out;
  }

  private noteSeen(address: unknown, labels: any): void {
    const raw = labels?.["herdr.seen"];
    if (typeof address !== "string" || typeof raw !== "string" || !/^\d+$/.test(raw)) return;
    this.seen.set(address, Math.max(this.seen.get(address) ?? 0, Number(raw)));
  }

  live(): { terminals: any[] } {
    return { terminals: this.terminals.filter((t) => t?.state === "live") };
  }

  /** Parent references from cores may still use host names: give them the record's own addresses. */
  liveFor(hello: any, machines: any): { terminals: any[] } {
    const live = structuredClone(this.live());
    const known: any[] = Array.isArray(machines?.machines) ? machines.machines : [];
    for (const t of live.terminals) {
      if (typeof t.parent !== "string") continue;
      const i = t.parent.indexOf("/");
      if (i < 0) continue;
      const [prefix, id] = [t.parent.slice(0, i), t.parent.slice(i + 1)];
      if ([hello?.core?.id, hello?.core?.name].includes(prefix)) {
        t.parent = id;
        continue;
      }
      let machine = known.find((m) => m.name === prefix || m.id === prefix);
      if (!machine) {
        const hosts = known.filter((m) => m.host === prefix);
        machine = hosts.length === 1 ? hosts[0] : undefined;
      }
      if (typeof machine?.name === "string") t.parent = `${machine.name}/${id}`;
    }
    return live;
  }

  /** `missed`: a fresh snapshot replaces everything. */
  missed(snapshot: { seq: number; terminals: readonly unknown[] }): Pushed {
    this.terminals = structuredClone([...snapshot.terminals]);
    this.seq = snapshot.seq;
    this.resynced = true;
    return { docs: true, terminals: true };
  }

  /** One `event` notification's params. */
  event(p: any): Pushed {
    if (typeof p?.seq === "number" && p.seq <= this.seq) return { docs: false, terminals: false };
    if (typeof p?.seq === "number") this.seq = p.seq;
    if (p?.type === "doc") return { docs: true, terminals: false };
    return { docs: false, terminals: this.apply(p) };
  }

  apply(p: any): boolean {
    const kind: string = p?.type ?? "";
    const address = p?.terminal;
    const data = p?.data ?? {};
    if (kind === "created" || kind === "restarted" || kind === "labels") this.noteSeen(address, data.labels);
    const at = this.terminals.findIndex((t) => t?.address === address);
    const whole = kind === "created" || kind === "restarted" ? data : kind === "labels" ? data.record : undefined;
    if (whole !== undefined && whole !== null) {
      const record = structuredClone(whole);
      if (at >= 0) {
        const prev = this.terminals[at];
        const since = agentSince(prev);
        if (kind === "labels" && statusWord(prev.status) === statusWord(record.status) && since !== null) record[AGENT_SINCE] = since;
        this.terminals[at] = record;
      } else this.terminals.push(record);
      return true;
    }
    if (at < 0) return false;
    if (kind === "removed") {
      this.terminals.splice(at, 1);
      return true;
    }
    const t = this.terminals[at];
    const set = (keys: string[]) => keys.forEach((k) => (t[k] = data[k] ?? null));
    switch (kind) {
      case "finished":
      case "lost":
        set(["reason", "exit_code", "signal", "finished_ms"]);
        t.state = kind === "lost" ? "live" : "finished";
        if (kind === "lost") t.pid = null;
        delete t.foreground;
        break;
      case "status": {
        const changed = statusWord(t.status) !== statusWord(data.status);
        if (typeof data.status_ms === "number" && data.status_ms > 0) t[AGENT_SINCE] = data.status_ms;
        else if (changed) t[AGENT_SINCE] = Date.now();
        for (const k of ["status", "records", "reported"]) t[k] = data[k] ?? null;
        break;
      }
      case "turn":
        set(["turn"]);
        break;
      case "title":
        set(["title"]);
        break;
      case "labels":
        set(["labels"]);
        break;
      case "keep":
        set(["keep"]);
        break;
      case "size":
        set(["cols", "rows"]);
        break;
      case "foreground":
        t.foreground = structuredClone(p.data ?? null);
        break;
      default:
        return false;
    }
    return true;
  }
}
