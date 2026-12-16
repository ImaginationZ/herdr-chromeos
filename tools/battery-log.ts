// Logs the Chromebook's battery every few seconds, from its Linux, for the
// owner's measurements (docs/power.md): power draw while discharging, and
// how much charge a sleep costs. Samples stop while the Chromebook sleeps
// (its Linux is frozen with it), so a gap in the log is a sleep.
//
//   bun tools/battery-log.ts [--every 10] [--label "app open, idle"] >> battery.csv
//   bun tools/battery-log.ts --summary battery.csv
//
// Reads /sys/class/power_supply/battery (current_now µA, voltage_now µV,
// capacity %, status). Nothing leaves the machine.

import { readFileSync } from "node:fs";

const BAT = "/sys/class/power_supply/battery";
const argv = process.argv.slice(2);
const opt = (name: string, fallback: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1]! : fallback);

const read = (f: string) => readFileSync(`${BAT}/${f}`, "utf8").trim();

function sample() {
  const uA = Number(read("current_now"));
  const uV = Number(read("voltage_now"));
  return { at: new Date().toISOString(), status: read("status"), capacity: Number(read("capacity")), watts: +((uA * uV) / 1e12).toFixed(3) };
}

if (argv.includes("--summary")) {
  const rows = readFileSync(opt("--summary", "battery.csv"), "utf8")
    .trim()
    .split("\n")
    .filter((l) => !l.startsWith("at,"))
    .map((l) => {
      const [at, label, status, capacity, watts] = l.split(",");
      return { at: Date.parse(at!), label: label!, status: status!, capacity: Number(capacity), watts: Number(watts) };
    });
  const every = Number(opt("--every", "10")) * 1000;
  const byLabel = new Map<string, { n: number; w: number; from: number; to: number; cap0: number; cap1: number }>();
  const sleeps: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const prev = rows[i - 1];
    if (prev && r.at - prev.at > every * 3)
      sleeps.push(`${new Date(prev.at).toISOString()} → ${new Date(r.at).toISOString()}: ${((r.at - prev.at) / 60000).toFixed(1)} min asleep, ${prev.capacity}% → ${r.capacity}%`);
    if (r.status !== "Discharging") continue;
    const s = byLabel.get(r.label) ?? { n: 0, w: 0, from: r.at, to: r.at, cap0: r.capacity, cap1: r.capacity };
    s.n++;
    s.w += r.watts;
    s.to = r.at;
    s.cap1 = r.capacity;
    byLabel.set(r.label, s);
  }
  for (const [label, s] of byLabel)
    console.log(`${label}: ${(s.w / s.n).toFixed(2)} W average over ${((s.to - s.from) / 60000).toFixed(1)} min awake (${s.n} samples), ${s.cap0}% → ${s.cap1}%`);
  for (const line of sleeps) console.log(`sleep: ${line}`);
  process.exit(0);
}

const every = Number(opt("--every", "10")) * 1000;
const label = opt("--label", "unlabeled").replaceAll(",", ";");
console.log("at,label,status,capacity,watts");
for (;;) {
  const s = sample();
  console.log(`${s.at},${label},${s.status},${s.capacity},${s.watts}`);
  await Bun.sleep(every);
}
