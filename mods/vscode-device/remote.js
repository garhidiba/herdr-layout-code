// Mirrors: a device's screen in a scrcpy window on this computer (60 fps; scrcpy takes the mouse and keyboard). Each
// runs as an hc terminal without Herdr labels (no tab shows it), named after its device, so the names alone say what
// runs: every pass compares the mirrors wanted with the live names and starts or ends terminals until they agree.
// A device on another machine goes through an ssh tunnel to that machine, one per machine, also an hc terminal here:
//   -L 127.0.0.1:<adb>:127.0.0.1:5037      this computer's adb (scrcpy's) talks to that machine's adb server,
//   -R 127.0.0.1:<video+i>:127.0.0.1:<…>   and the device's video comes back (scrcpy's `adb reverse`, which lands on
//                                          the adb server's computer, that machine) to scrcpy listening here.
// The ports ride in the tunnel's name, so a reload finds them again. A machine reached through a command (hc machine
// add --via) has no ssh: its devices are listed and driven, never mirrored. Pure rules, no Herdr imports.
import { TOOLS_PATH } from "./devices.js";

// Ports the tunnel sends back per machine: one scrcpy each, so this many mirrors on one machine at once.
export const VIDEO_PORTS = 5;
// A mirror started that isn't live after this long, or that was live and ended, is dropped (ms).
export const GRACE = 6000;
// Tunnel starts in a row that never got a mirror going before the mirror is dropped.
export const TUNNEL_TRIES = 3;

// hc terminal names are 1-32 of a-z 0-9 - _: FNV-1a over UTF-8 bytes (read off encodeURIComponent: Herdr's QuickJS
// has no TextEncoder), as vscode-explorer's desktop.js names its links.
export function fnv(text) {
  let h = 0x811c9dc5;
  const s = encodeURIComponent(text);
  for (let i = 0; i < s.length; i++) {
    const c = s[i] === "%" ? parseInt(s.slice(i + 1, i + 3), 16) : s.charCodeAt(i);
    if (s[i] === "%") i += 2;
    h = Math.imul(h ^ c, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
export const PREFIX = "vsd-";
export const mirrorName = (machine, serial) => `vsd-m-${fnv(`${machine ?? ""}\u0000${serial}`)}`;
export const tunnelName = (machine, adb, video) => `vsd-t-${fnv(machine)}-${adb}-${video}`;
export function parseTunnel(name) {
  const m = /^vsd-t-([0-9a-f]{8})-(\d{4,5})-(\d{4,5})$/.exec(name);
  return m ? { hash: m[1], adb: Number(m[2]), video: Number(m[3]) } : null;
}
// Fresh ports: adb's in 20000-49999, the video range in 50000-59995.
export const pickPorts = (random = Math.random) => [20000 + Math.floor(random() * 30000), 50000 + Math.floor(random() * 1999) * VIDEO_PORTS];

// ssh's address from an `hc machine ls` target: a Host alias, user@host, or user@host:port (link.cjs' reading).
export function sshAddress(target) {
  const m = /^([^[\]]*?):(\d+)$/.exec(target);
  return m ? ["-p", m[2], m[1]] : [target];
}
// The tunnel's argv: never asks for a password (hc machine login does that), fails whole when a port is taken.
export function tunnelArgv(target, adb, video) {
  const back = [];
  for (let i = 0; i < VIDEO_PORTS; i++) back.push("-R", `127.0.0.1:${video + i}:127.0.0.1:${video + i}`);
  return ["ssh", "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=10", "-L", `127.0.0.1:${adb}:127.0.0.1:5037`, ...back, ...sshAddress(target)];
}

// scrcpy here: $1 serial, $2 window title, $3 the adb server (tcp:127.0.0.1:<port>, "" for this computer's), $4 the
// video ports ("" for scrcpy's own).
export const MIRROR = `${TOOLS_PATH}
if [ -n "$3" ]; then ADB_SERVER_SOCKET=$3; export ADB_SERVER_SOCKET; fi
if [ -n "$4" ]; then exec scrcpy -s "$1" --window-title "$2" --port "$4"; fi
exec scrcpy -s "$1" --window-title "$2"`;
export const mirrorArgv = (serial, title, tunnel) => ["sh", "-c", MIRROR, "herdr-vscode", serial, title,
  tunnel ? `tcp:127.0.0.1:${tunnel.adb}` : "", tunnel ? `${tunnel.video}:${tunnel.video + VIDEO_PORTS - 1}` : ""];
export const hcRunArgs = (name, argv) => ["run", "--bg", "--no-parent", "--rm", "--name", name, "--", ...argv];

// Whether a device on `machine` (null: this computer) can be mirrored here, and why not: `row` its `hc machine ls` row,
// `scrcpy` whether this computer has scrcpy (null: not known yet).
export function mirrorReach(machine, row, scrcpy, platform = "android") {
  if (platform === "ios") return machine ? { ok: false, why: "The iOS Simulator shows only on its own Mac" } : { ok: true, why: null };
  if (scrcpy === false) return { ok: false, why: "scrcpy isn't installed on this computer (brew install scrcpy)" };
  if (!machine) return { ok: true, why: null };
  if (!row || row.state !== "connected") return { ok: false, why: `${machine} isn't connected` };
  if (row.via) return { ok: false, why: `${machine} is reached through a command, with no ssh to tunnel adb over` };
  if (!row.target || row.target.startsWith("-")) return { ok: false, why: `${machine} has no ssh address` };
  return { ok: true, why: null };
}

// One pass. `wanted`: [{ machine, serial, title, started, tries }] (shared, so a reload keeps them); `scans`:
// { [machine ?? ""]: { devices } | { error } } as last read; `machines`: hc machine ls rows; `running`: the live hc
// terminal names now, `before`: at the last pass; `scrcpy`: as mirrorReach's. Returns the commands ({ start: [{ name,
// argv }], stop: [name] }), the mirrors still wanted (each `started` / `tries` brought up to date) and the dropped ones
// with why: "closed" (ended after it ran: its window closed), "gone" (the device left), "failed", "unreachable".
export function planMirrors({ wanted, scans, machines, running, before = new Set(), now, scrcpy, ports = pickPorts }) {
  const rows = new Map((machines ?? []).map(m => [m.name, m]));
  const tunnels = new Map();
  for (const name of [...running].sort()) {
    const t = parseTunnel(name);
    if (t && !tunnels.has(t.hash)) tunnels.set(t.hash, { ...t, name });
  }
  const start = [], keep = [], dropped = [], startedTunnel = new Set();
  const drop = (w, why) => dropped.push({ ...w, why });
  for (const w0 of wanted ?? []) {
    const w = { started: 0, tries: 0, ...w0 }, name = mirrorName(w.machine, w.serial), live = running.has(name);
    const scan = scans?.[w.machine ?? ""];
    if (scan && !scan.error && !(scan.devices ?? []).some(d => d.serial === w.serial && d.state === "device")) { drop(w, "gone"); continue; }
    const reach = mirrorReach(w.machine, rows.get(w.machine), scrcpy);
    if (!reach.ok) { drop({ ...w, note: reach.why }, "unreachable"); continue; }
    if (!w.machine) {
      if (live) w.started ||= now;
      else if (w.started) { if (now - w.started > GRACE) { drop(w, before.has(name) ? "closed" : "failed"); continue; } }
      else { start.push({ name, argv: mirrorArgv(w.serial, w.title, null) }); w.started = now; }
      keep.push(w);
      continue;
    }
    const hash = fnv(w.machine), tunnel = tunnels.get(hash);
    if (!tunnel) {
      if (w.tries >= TUNNEL_TRIES) { drop(w, "failed"); continue; }
      if (!startedTunnel.has(hash)) {
        const [adb, video] = ports();
        start.push({ name: tunnelName(w.machine, adb, video), argv: tunnelArgv(rows.get(w.machine).target, adb, video) });
        startedTunnel.add(hash);
      }
      keep.push({ ...w, started: 0, tries: w.tries + 1 });
      continue;
    }
    if (live) { w.started ||= now; w.tries = 0; }
    else if (w.started) { if (now - w.started > GRACE) { drop(w, before.has(name) ? "closed" : "failed"); continue; } }
    else if (before.has(tunnel.name)) { start.push({ name, argv: mirrorArgv(w.serial, w.title, tunnel) }); w.started = now; }
    keep.push(w);
  }
  // What runs and nobody wants any more: mirrors not kept (Stop, a reload's leftovers, a dropped one still running),
  // the tunnel of a machine with no mirror kept, a second tunnel to one machine, and a mirror whose tunnel is gone.
  const mirrors = new Set(keep.map(w => mirrorName(w.machine, w.serial)));
  const remote = new Set(keep.filter(w => w.machine && tunnels.has(fnv(w.machine))).map(w => fnv(w.machine)));
  const lost = new Set(keep.filter(w => w.machine && !tunnels.has(fnv(w.machine))).map(w => mirrorName(w.machine, w.serial)));
  const stop = [...running].filter(n => {
    if (n.startsWith("vsd-m-")) return !mirrors.has(n) || lost.has(n);
    const t = parseTunnel(n);
    return Boolean(t) && (!remote.has(t.hash) || tunnels.get(t.hash).name !== n);
  });
  return { start, stop, wanted: keep, dropped };
}
