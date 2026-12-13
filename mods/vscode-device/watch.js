// The Devices column's background pass, run every PASS_MS by the copy in layouts/vscode.json's floating `device-watch`
// block (always loaded, it draws nothing; the column itself only starts once shown): scan the machines (devices.js
// SCAN), take herdr-device's requests, show the column when a device appears on the active space's machine, and keep
// the mirrors and tunnels as wanted (remote.js). Everything it learns goes into shared values the column draws from.
// Herdr's calls come in as `io`, so node tests drive it with stand-ins.
import { SCAN, parseScan, arrivals, isReady, deviceKey, deviceName, deviceKind } from "./devices.js";
import { parseRequest, parseCommand } from "./requests.js";
import { planMirrors, mirrorName, isMirrorFor, hcRunArgs, mirrorReach, PREFIX } from "./remote.js";
import { DEPS_CHECK, parseDepsCheck } from "./actions.js";

export const COLUMN = "device-panel";
// { at, active, machines: [{ name, kind, state, adb, devices, error, at }], scrcpy }: what the column lists.
export const STATE = "vscode-device.state";
// [{ machine, serial, title, started, tries }]: the mirrors wanted (remote.js planMirrors).
export const MIRRORS = "vscode-device.mirrors";
// [device key]: devices shown when the person closed the column; they never open it again by themselves.
export const DISMISSED = "vscode-device.dismissed";
// { key, at }: the row to bring forward (a request, an arrival).
export const FOCUS = "vscode-device.focus";
// A time: the column asks for a pass now (a Mirror or Stop click, a refresh).
export const KICK = "vscode-device.kick";

export const PASS_MS = 3000;
// The other machines are scanned every this many passes (every OTHERS_SHOWN while the column shows).
const OTHERS = 5, OTHERS_SHOWN = 2;
const DISMISSED_MAX = 100;

// vscode-settings.json's device.autoOpen (default true) and device.autoMirror (default false); comments and trailing
// commas allowed, as vscode-settings' `loose`.
export function readSettings(text) {
  let raw = {};
  try { raw = JSON.parse(String(text ?? "{}").replace(/^\uFEFF/, "").replace(/("(?:[^"\\]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, s) => s ?? "").replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (m, s, t) => s ?? t)) ?? {}; } catch {}
  return { autoOpen: raw["device.autoOpen"] !== false, autoMirror: raw["device.autoMirror"] === true };
}

// The machines to list: this computer, then every connected one (`hc machine ls` rows), each with how it is reached.
export function machineList(rows) {
  return [{ name: null, kind: "local", state: "connected" },
    ...(rows ?? []).map(r => ({ name: r.name, kind: r.via ? "via" : "ssh", state: r.state, target: r.target ?? null }))];
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const depsReady = (d) => Boolean(d && d.ffmpeg && d.scrcpy && d.scrcpyServer);

// io: { exec, hc, run, notify, shared, setShared, readSettings: async () => text }. Returns { pass(active, shown),
// command(text, active), hidden(), close() }; `active` is the shown space's machine (null: this computer), `shown`
// whether the column shows.
export function createWatcher(io) {
  let passes = 0, busy = false, deps = null, before = new Set(), wasShown = null, adopted = false;
  const scans = {}, seen = {}; // per machine ("" for this computer): the last scan; the ready device keys it had
  const json = async (args) => { try { const r = await io.hc(args); return r.code === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };

  async function scan(name) {
    try {
      const r = await io.exec("sh", ["-c", SCAN], { on: name, timeout: 15000 });
      return parseScan(r.stdout) ?? { error: (r.stderr || `exit ${r.code}`).trim().slice(0, 200) };
    } catch (e) { return { error: String(e?.message ?? e).slice(0, 200) }; }
  }

  const find = (serial, active) => {
    const order = [active ?? "", ...Object.keys(scans).filter(k => k !== (active ?? ""))];
    for (const m of order) { const d = scans[m]?.devices?.find(x => x.serial === serial); if (d) return { machine: m || null, device: d }; }
    return null;
  };
  const isMirrored = (key) => Boolean(key) && (io.shared(MIRRORS) ?? []).some(w => deviceKey(w.machine, w.serial) === key);
  const show = (key) => {
    io.run("layout.show", { id: COLUMN });
    if (key && !isMirrored(key)) io.setShared(FOCUS, { key, at: Date.now() });
  };
  const wantMirror = (machine, device) => {
    const list = io.shared(MIRRORS) ?? [];
    if (list.some(w => w.machine === machine && w.serial === device.serial)) return;
    io.setShared(MIRRORS, [...list, {
      machine,
      serial: device.serial,
      platform: device.platform ?? "android",
      deviceName: deviceName(device),
      title: `${deviceName(device)} (${machine ?? "this computer"})`,
      started: 0,
      tries: 0,
    }]);
  };

  // A request (herdr-device, nextCommand) for a device on `machine` (null: find it, the active machine first).
  function handle(req, machine, active) {
    if (!req) return;
    const hit = req.serial ? (machine !== undefined ? { machine, device: scans[machine ?? ""]?.devices?.find(d => d.serial === req.serial) } : find(req.serial, active)) : null;
    if (req.action === "open-tab") {
      const stageKey = hit?.device ? deviceKey(hit.machine, req.serial) : undefined;
      io.run("tab.new", { name: "Devices", mod: "vscode-device", props: stageKey ? { tab: true, stageKey } : { tab: true } });
      return;
    }
    if (req.action === "open") return show(hit?.device ? deviceKey(hit.machine, req.serial) : null);
    if (!hit?.device) return io.notify({ title: "Devices", body: `No device ${req.serial} to mirror`, level: "warning" });
    if (hit.device.platform === "android" || hit.device.platform === "ios") wantMirror(hit.machine, hit.device);
    show(deviceKey(hit.machine, req.serial));
  }

  async function mirrors(rows, now) {
    let wanted = io.shared(MIRRORS) ?? [];
    if (adopted && !wanted.length && !before.size) return;
    const list = await json(["ls", "--json"]);
    if (!list) return;
    const running = new Set((list.terminals ?? []).filter(t => t.state === "live" && t.name?.startsWith(PREFIX)).map(t => t.name));
    // After a restart or a reload: mirrors still running are taken over; ones that ended meanwhile are forgotten.
    if (!adopted) { adopted = true; wanted = wanted.filter(w => !w.started || [...running].some(n => isMirrorFor(n, w.machine, w.serial))); }
    const plan = planMirrors({ wanted, scans, machines: rows, running, before, now, deps, appHome: io.appHome?.() ?? "" });
    before = running;
    if (!same(plan.wanted, wanted)) io.setShared(MIRRORS, plan.wanted);
    for (const d of plan.dropped) {
      if (d.why === "failed") io.notify({ title: `Mirror of ${d.title} failed`, body: d.machine ? `The ssh tunnel to ${d.machine} or embedded stream didn't start.` : `The embedded stream for ${d.serial} didn't start.`, level: "warning" });
      if (d.why === "unreachable") io.notify({ title: `No mirror of ${d.title}`, body: d.note, level: "info" });
    }
    await Promise.all([
      ...plan.stop.map(name => io.hc(["kill", name]).catch(() => {})),
      ...plan.start.map(s => io.hc(hcRunArgs(s.name, s.argv)).catch(() => {})),
    ]);
  }

  async function pass(active, shown) {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      if (!depsReady(deps)) {
        deps = await io.exec(...DEPS_CHECK).then(r => (r.code === 0 ? parseDepsCheck(r.stdout) : null), () => null);
      }
      const rows = (await json(["machine", "ls", "--json"]))?.machines ?? [];
      const machines = machineList(rows);
      const all = passes++ % (shown ? OTHERS_SHOWN : OTHERS) === 0;
      const targets = machines.filter(m => m.state === "connected" && (all || m.name === active));
      const results = await Promise.all(targets.map(m => scan(m.name)));
      targets.forEach((m, i) => { scans[m.name ?? ""] = { ...results[i], at: now }; });
      for (const k of Object.keys(scans)) if (k && !rows.some(r => r.name === k)) delete scans[k];

      // Requests left on each machine scanned.
      const nowSec = Math.floor(now / 1000);
      targets.forEach((m, i) => { for (const line of results[i].requests ?? []) handle(parseRequest(line, nowSec), m.name, active); });

      // Arrivals: a machine's first scan takes stock; later ones on the active machine may open the column.
      const fresh = [];
      targets.forEach((m, i) => {
        if (results[i].error) return;
        const k = m.name ?? "", r = arrivals(seen[k] ?? null, { [k]: results[i] });
        seen[k] = r.now;
        if (m.name === active) fresh.push(...r.fresh);
      });
      if (fresh.length) {
        const settings = readSettings(await io.readSettings().catch(() => null));
        const dismissed = new Set(io.shared(DISMISSED) ?? []);
        const opening = fresh.filter(k => !dismissed.has(k));
        const devices = fresh.map(k => scans[active ?? ""].devices.find(d => deviceKey(active, d.serial) === k));
        if (settings.autoMirror) for (const d of devices) if (d && mirrorReach(active, rows.find(r => r.name === active), deps, d.platform).ok) wantMirror(active, d);
        if (settings.autoOpen && opening.length) {
          const d = devices[fresh.indexOf(opening[0])];
          const focusKey = isMirrored(opening[0]) ? null : opening[0];
          if (!shown) show(focusKey); else if (focusKey) io.setShared(FOCUS, { key: focusKey, at: now });
          io.notify({ title: `${deviceName(d)} is ready`, body: `${deviceKind(d)}${active ? ` on ${active}` : ""}`, level: "info", timeout: 4000 });
        }
      }

      await mirrors(rows, now);

      const state = { active, scrcpy: deps?.scrcpy ?? null, deps, machines: machines.map(m => {
        const s = scans[m.name ?? ""];
        return { ...m, adb: s?.adb ?? null, devices: s?.devices ?? [], error: s?.error ?? null, at: s?.at ?? null };
      }) };
      const old = io.shared(STATE);
      if (!old || !same({ ...old, at: 0, machines: old.machines?.map(m => ({ ...m, at: 0 })) }, { ...state, at: 0, machines: state.machines.map(m => ({ ...m, at: 0 })) }))
        io.setShared(STATE, { ...state, at: now });
    } finally { busy = false; }
  }

  // The column shown → hidden: the person closed it; the devices it showed won't open it again.
  function watchShown(shown) {
    if (wasShown && !shown) {
      const keys = Object.entries(scans).flatMap(([m, s]) => (s.devices ?? []).filter(isReady).map(d => deviceKey(m || null, d.serial)));
      const list = [...new Set([...(io.shared(DISMISSED) ?? []), ...keys])].slice(-DISMISSED_MAX);
      if (!same(list, io.shared(DISMISSED) ?? [])) io.setShared(DISMISSED, list);
    }
    wasShown = shown;
  }

  async function close() {
    io.setShared(MIRRORS, []);
    const list = await json(["ls", "--json"]);
    await Promise.all((list?.terminals ?? []).filter(t => t.name?.startsWith(PREFIX)).map(t => io.hc(["kill", t.name]).catch(() => {})));
  }

  return { pass, watchShown, close, command: (text, active) => handle(parseCommand(text), undefined, active) };
}

// The column's Stop: no longer wanted, and its terminal ended now (the next pass ends the tunnel).
export async function stopMirror(io, machine, serial) {
  const list = io.shared(MIRRORS) ?? [];
  const entry = list.find(w => w.machine === machine && w.serial === serial);
  io.setShared(MIRRORS, list.filter(w => !(w.machine === machine && w.serial === serial)));
  const targets = new Set([
    mirrorName(machine, serial, entry && (entry.platform ?? "android") === "android" ? entry.maxSize : null),
  ]);
  try {
    const r = await io.hc(["ls", "--json"]);
    if (r?.code === 0) {
      const parsed = JSON.parse(r.stdout);
      for (const t of parsed?.terminals ?? []) {
        if (t.name && isMirrorFor(t.name, machine, serial)) targets.add(t.name);
      }
    }
  } catch {}
  await Promise.all([...targets].map(name => io.hc(["kill", name]).catch(() => {})));
}
