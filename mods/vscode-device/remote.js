// Mirrors: a device's screen streamed into the Devices column as rolling JPEG frames (Android: scrcpy-server H.264 ->
// ffmpeg MJPEG -> .frames/<key>/; iOS: simctl screenshot loop). Each stream runs as an hc terminal without Herdr labels,
// named after its device, so the live names alone say what runs.
// A device on another machine goes through one -L-only ssh tunnel per machine (no remote sshd -R needed):
//   -L 127.0.0.1:<adb>:127.0.0.1:5037          local adb talks to the remote adb server,
//   -L 127.0.0.1:<stream+i>:127.0.0.1:<…>      local stream-android.mjs connects to adb forward on the remote machine.
// Pure rules, no Herdr imports.
import { TOOLS_PATH } from "./devices.js";
import { fnv, frameDirKey } from "./frames.js";

export { fnv, frameDirKey };

// Forwarded stream ports per remote machine tunnel: up to this many simultaneous Android mirrors per machine.
export const VIDEO_PORTS = 5;
// A mirror started that isn't live after this long, or that was live and ended, is dropped (ms).
export const GRACE = 6000;
// Tunnel starts in a row that never got a mirror going before the mirror is dropped.
export const TUNNEL_TRIES = 3;

export const PREFIX = "vsd-";
export const mirrorName = (machine, serial, maxSize = null) => {
  const base = `vsd-m-${fnv(`${machine ?? ""}\u0000${serial}`)}`;
  return Number.isFinite(maxSize) && maxSize > 0 ? `${base}-${maxSize}` : base;
};
export function isMirrorFor(name, machine, serial) {
  const base = mirrorName(machine, serial);
  return name === base || name.startsWith(`${base}-`);
}
export const popoutName = (machine, serial) => `vsd-p-${fnv(`${machine ?? ""}\u0000${serial}`)}`;
export const tunnelName = (machine, adb, video) => `vsd-t-${fnv(machine)}-${adb}-${video}`;
export function parseTunnel(name) {
  const m = /^vsd-t-([0-9a-f]{8})-(\d{4,5})-(\d{4,5})$/.exec(name);
  return m ? { hash: m[1], adb: Number(m[2]), video: Number(m[3]) } : null;
}
// Fresh ports: adb's in 20000-49999, the stream range in 50000-59995.
export const pickPorts = (random = Math.random) => [20000 + Math.floor(random() * 30000), 50000 + Math.floor(random() * 1999) * VIDEO_PORTS];
const localStreamPort = (serial) => 27183 + (parseInt(fnv(serial), 16) % 2000);

// ssh's address from an `hc machine ls` target: a Host alias, user@host, or user@host:port.
export function sshAddress(target) {
  const m = /^([^[\]]*?):(\d+)$/.exec(target);
  return m ? ["-p", m[2], m[1]] : [target];
}

// Pure -L ssh tunnel: adb server + stream ports, never asks for a password, fails whole when a port is taken.
export function tunnelArgv(target, adb, stream) {
  const forwards = ["-L", `127.0.0.1:${adb}:127.0.0.1:5037`];
  for (let i = 0; i < VIDEO_PORTS; i++) {
    forwards.push("-L", `127.0.0.1:${stream + i}:127.0.0.1:${stream + i}`);
  }
  return [
    "ssh", "-N",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=10",
    "-o", "Compression=no",
    ...forwards,
    ...sshAddress(target),
  ];
}

// Embedded stream workers: all dynamic values passed as positional parameters, never interpolated.
export const ANDROID_STREAM = `${TOOLS_PATH}
if [ -n "$5" ]; then
  exec node "$1" --serial "$2" --out-dir "$3" --port "$4" --max-size "$6" --adb-socket "$5"
fi
exec node "$1" --serial "$2" --out-dir "$3" --port "$4" --max-size "$6"`;

export const IOS_STREAM = `${TOOLS_PATH}
script=$1; udid=$2; out=$3; title=$4; max_size=$5; ssh_target=$6
set -- "$script" --udid "$udid" --out-dir "$out"
if [ -n "$title" ]; then set -- "$@" --title "$title"; fi
if [ -n "$max_size" ]; then set -- "$@" --max-size "$max_size"; fi
if [ -n "$ssh_target" ]; then set -- "$@" --ssh-target "$ssh_target"; fi
exec node "$@"`;

export function mirrorArgv(serial, outDir, { platform = "android", appHome = "", port = 27183, tunnel = null, maxSize, title = "", sshTarget = "" } = {}) {
  const bin = appHome ? `${appHome}/mods/vscode-device/bin` : "mods/vscode-device/bin";
  if (platform === "ios") {
    const size = Number.isFinite(maxSize) && maxSize > 0 ? String(maxSize) : "";
    return ["sh", "-c", IOS_STREAM, "herdr-vscode", `${bin}/stream-ios.mjs`, serial, outDir, title ? String(title) : "", size, sshTarget ? String(sshTarget) : ""];
  }
  return [
    "sh", "-c", ANDROID_STREAM, "herdr-vscode",
    `${bin}/stream-android.mjs`,
    serial,
    outDir,
    String(port),
    tunnel ? `tcp:127.0.0.1:${tunnel.adb}` : "",
    String(maxSize || 1080),
  ];
}

// Optional external scrcpy window (Pop out): $1 serial, $2 title, $3 adb server socket, $4 tunnel-forward port range.
export const POPOUT = `${TOOLS_PATH}
if [ -n "$3" ]; then ADB_SERVER_SOCKET=$3; export ADB_SERVER_SOCKET; fi
if [ -n "$4" ]; then exec scrcpy -s "$1" --window-title "$2" --tunnel-forward --port "$4"; fi
exec scrcpy -s "$1" --window-title "$2"`;

export const popoutArgv = (serial, title, tunnel) => [
  "sh", "-c", POPOUT, "herdr-vscode",
  serial,
  title,
  tunnel ? `tcp:127.0.0.1:${tunnel.adb}` : "",
  tunnel ? `${tunnel.video}:${tunnel.video + VIDEO_PORTS - 1}` : "",
];

export const hcRunArgs = (name, argv) => ["run", "--bg", "--no-parent", "--rm", "--name", name, "--", ...argv];

// Normalizes either a boolean scrcpy flag (legacy) or a { ffmpeg, scrcpy, scrcpyServer } deps object.
function normalizeDeps(deps) {
  if (deps === null || deps === undefined) return { ffmpeg: null, scrcpy: null, scrcpyServer: null };
  if (typeof deps === "boolean") return { ffmpeg: true, scrcpy: deps, scrcpyServer: deps };
  return {
    ffmpeg: deps.ffmpeg ?? null,
    scrcpy: deps.scrcpy ?? null,
    scrcpyServer: deps.scrcpyServer ?? null,
  };
}

function sshReach(machine, row) {
  if (!machine) return { ok: true, why: null };
  if (!row || row.state !== "connected") return { ok: false, why: `${machine} isn't connected` };
  if (row.via) return { ok: false, why: `${machine} is reached through a command, with no ssh to tunnel adb over` };
  if (!row.target || row.target.startsWith("-")) return { ok: false, why: `${machine} has no ssh address` };
  return { ok: true, why: null };
}

// Whether a device on `machine` (null: this computer) can be mirrored in the column, and why not.
export function mirrorReach(machine, row, deps, platform = "android") {
  if (platform === "ios") return sshReach(machine, row);
  const d = normalizeDeps(deps);
  const noScrcpy = d.scrcpy === false || d.scrcpyServer === false;
  const noFfmpeg = d.ffmpeg === false;
  if (noScrcpy && noFfmpeg) return { ok: false, why: "scrcpy and ffmpeg aren't installed on this computer (brew install scrcpy ffmpeg)" };
  if (noScrcpy) return { ok: false, why: "scrcpy (or scrcpy-server) isn't installed on this computer (brew install scrcpy)" };
  if (noFfmpeg) return { ok: false, why: "ffmpeg isn't installed on this computer (brew install ffmpeg)" };
  return sshReach(machine, row);
}

// One pass: compares wanted embedded mirrors with live hc terminals and plans starts, stops, and drops.
export function planMirrors({ wanted, scans, machines, running, before = new Set(), now, scrcpy = null, deps = null, appHome = "", ports = pickPorts }) {
  const effectiveDeps = deps ?? scrcpy;
  const rows = new Map((machines ?? []).map(m => [m.name, m]));
  const tunnels = new Map();
  for (const name of [...running].sort()) {
    const t = parseTunnel(name);
    if (t && !tunnels.has(t.hash)) tunnels.set(t.hash, { ...t, name });
  }
  const start = [], keep = [], dropped = [], startedTunnel = new Set();
  const remoteSlots = new Map(); // tunnel hash -> next slot index
  const drop = (w, why) => dropped.push({ ...w, why });
  const framesRoot = appHome ? `${appHome}/mods/vscode-device/.frames` : "mods/vscode-device/.frames";

  const mirrorKey = (w) => mirrorName(w.machine, w.serial, (w.platform ?? "android") === "android" ? w.maxSize : null);

  for (const w0 of wanted ?? []) {
    const platform = w0.platform ?? "android";
    const w = { started: 0, tries: 0, platform, ...w0 };
    const name = mirrorKey(w), live = running.has(name);
    const switching = !live && (
      [...running].some(n => n !== name && isMirrorFor(n, w.machine, w.serial))
      || [...before].some(n => n !== name && isMirrorFor(n, w.machine, w.serial))
    );
    if (switching) w.started = 0;
    const outDir = `${framesRoot}/${frameDirKey(w.machine, w.serial)}`;
    const scan = scans?.[w.machine ?? ""];
    if (scan && !scan.error && !(scan.devices ?? []).some(d => d.serial === w.serial && (d.state === "device" || d.state === "booted"))) {
      drop(w, "gone");
      continue;
    }
    const reach = mirrorReach(w.machine, rows.get(w.machine), effectiveDeps, platform);
    if (!reach.ok) { drop({ ...w, note: reach.why }, "unreachable"); continue; }

    if (!w.machine || platform === "ios") {
      if (live) w.started ||= now;
      else if (w.started) { if (now - w.started > GRACE) { drop(w, before.has(name) ? "closed" : "failed"); continue; } }
      else {
        const opts = platform === "ios"
          ? (w.machine
            ? { platform: "ios", appHome, title: w.deviceName ?? "", maxSize: w.maxSize || 1080, sshTarget: rows.get(w.machine).target }
            : { platform: "ios", appHome })
          : { platform, appHome, port: localStreamPort(w.serial), tunnel: null, maxSize: w.maxSize || 1080 };
        start.push({ name, argv: mirrorArgv(w.serial, outDir, opts) });
        w.started = now;
      }
      keep.push(w);
      continue;
    }

    const hash = fnv(w.machine), tunnel = tunnels.get(hash);
    if (!tunnel) {
      if (w.tries >= TUNNEL_TRIES) { drop(w, "failed"); continue; }
      if (!startedTunnel.has(hash)) {
        const [adb, stream] = ports();
        start.push({ name: tunnelName(w.machine, adb, stream), argv: tunnelArgv(rows.get(w.machine).target, adb, stream) });
        startedTunnel.add(hash);
      }
      keep.push({ ...w, started: 0, tries: w.tries + 1 });
      continue;
    }

    const slot = remoteSlots.get(hash) ?? 0;
    remoteSlots.set(hash, (slot + 1) % VIDEO_PORTS);
    if (live) { w.started ||= now; w.tries = 0; }
    else if (w.started) { if (now - w.started > GRACE) { drop(w, before.has(name) ? "closed" : "failed"); continue; } }
    else if (before.has(tunnel.name)) {
      start.push({ name, argv: mirrorArgv(w.serial, outDir, { platform, appHome, port: tunnel.video + slot, tunnel, maxSize: w.maxSize || 1080 }) });
      w.started = now;
    }
    keep.push(w);
  }

  const mirrors = new Set(keep.map(mirrorKey));
  const isRemoteAndroid = (w) => Boolean(w.machine) && (w.platform ?? "android") === "android";
  const remote = new Set(keep.filter(w => isRemoteAndroid(w) && tunnels.has(fnv(w.machine))).map(w => fnv(w.machine)));
  const lost = new Set(keep.filter(w => isRemoteAndroid(w) && !tunnels.has(fnv(w.machine))).map(mirrorKey));
  const stop = [...running].filter(n => {
    if (n.startsWith("vsd-m-")) return !mirrors.has(n) || lost.has(n);
    const t = parseTunnel(n);
    return Boolean(t) && (!remote.has(t.hash) || tunnels.get(t.hash).name !== n);
  });
  return { start, stop, wanted: keep, dropped };
}
