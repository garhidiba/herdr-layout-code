// node --test mods/vscode-device/test/watch.test.mjs — the background pass (watch.js) against stand-ins for Herdr's
// exec / hc / run / notify / shared: arrivals open the column once, a closed column remembers its devices, requests
// and commands reach their device, mirrors start and end as hc terminals.
import test from "node:test";
import assert from "node:assert/strict";
import { createWatcher, stopMirror, readSettings, machineList, STATE, MIRRORS, DISMISSED, FOCUS, COLUMN } from "../watch.js";
import { deviceKey } from "../devices.js";
import { mirrorName } from "../remote.js";

const adbOut = (rows) => `@@adb\nList of devices attached\n${rows.map(([s, st]) => `${s}  ${st} product:sdk_gphone64_arm64 model:Pixel_8 transport_id:1`).join("\n")}\n@@ios\n@@req\n`;
// A world: devices per machine (null: this computer), request lines waiting per machine, live hc terminals.
function world({ machines = [], settings = "{}" } = {}) {
  const w = { devices: { "": [] }, requests: {}, live: new Set(), calls: [], notes: [], shared: new Map(), runs: [], settings };
  const io = {
    exec: async (cmd, args, opt) => {
      if (args?.[1]?.includes("command -v ffmpeg")) return { code: 0, stdout: "ffmpeg=1\nscrcpy=1\nserver=1\n", stderr: "" };
      if (args?.[1]?.includes("command -v scrcpy")) return { code: 0, stdout: "", stderr: "" };
      const k = opt?.on ?? "";
      if (w.down === k) throw new Error("unreachable");
      const req = (w.requests[k] ?? []).join("\n");
      w.requests[k] = [];
      return { code: 0, stdout: `${adbOut(w.devices[k] ?? [])}${req ? `${req}\n` : ""}@@end\n`, stderr: "" };
    },
    hc: async (args) => {
      w.calls.push(args);
      if (args[0] === "machine") return { code: 0, stdout: JSON.stringify({ machines }), stderr: "" };
      if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: [...w.live].map(name => ({ name, state: "live" })) }), stderr: "" };
      if (args[0] === "run") { w.live.add(args[5]); return { code: 0, stdout: "", stderr: "" }; }
      if (args[0] === "kill") { w.live.delete(args[1]); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 1, stdout: "", stderr: "" };
    },
    run: (name, args) => w.runs.push([name, args]),
    notify: (n) => w.notes.push(n),
    shared: (k) => w.shared.get(k),
    setShared: (k, v) => w.shared.set(k, v),
    appHome: () => "/tmp/herdr-home",
    readSettings: async () => w.settings,
  };
  return { w, io, watcher: createWatcher(io) };
}
const shows = (w) => w.runs.filter(([n, a]) => n === "layout.show" && a.id === COLUMN).length;
const nowSec = () => Math.floor(Date.now() / 1000);

test("settings: auto open on, auto mirror off, unless the file says otherwise", () => {
  assert.deepEqual(readSettings(null), { autoOpen: true, autoMirror: false });
  assert.deepEqual(readSettings('{ // c\n "device.autoOpen": false, "device.autoMirror": true, }'), { autoOpen: false, autoMirror: true });
  assert.deepEqual(machineList([{ name: "fly", via: true, state: "connected" }]).map(m => [m.name, m.kind]), [[null, "local"], ["fly", "via"]]);
});

test("a device already there at start opens nothing; one that boots later opens the column once, with a toast", async () => {
  const { w, watcher } = world();
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  assert.equal(shows(w), 0);
  w.devices[""].push(["emulator-5556", "device"]);
  await watcher.pass(null, false);
  assert.equal(shows(w), 1);
  assert.match(w.notes[0].title, /Pixel 8 is ready/);
  assert.equal(w.shared.get(FOCUS).key, deviceKey(null, "emulator-5556"));
  await watcher.pass(null, false);
  assert.equal(shows(w), 1, "only on arrival");
  const state = w.shared.get(STATE);
  assert.deepEqual(state.machines[0].devices.map(d => d.serial), ["emulator-5554", "emulator-5556"]);
});

test("once the person closes the column, its devices don't open it again; a new one does", async () => {
  const { w, watcher } = world();
  await watcher.pass(null, false);
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  assert.equal(shows(w), 1);
  watcher.watchShown(true);
  watcher.watchShown(false);
  assert.deepEqual(w.shared.get(DISMISSED), [deviceKey(null, "emulator-5554")]);
  w.devices[""] = [];
  await watcher.pass(null, false);
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  assert.equal(shows(w), 1, "the same emulator booted again");
  w.devices[""].push(["R5CT", "device"]);
  await watcher.pass(null, false);
  assert.equal(shows(w), 2);
});

test("auto open off: arrivals stay quiet; auto mirror: a new Android device gets its mirror", async () => {
  const { w, watcher } = world({ settings: '{"device.autoOpen": false, "device.autoMirror": true}' });
  await watcher.pass(null, false);
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  assert.equal(shows(w), 0);
  assert.deepEqual(w.shared.get(MIRRORS).map(m => m.serial), ["emulator-5554"]);
  assert.ok(w.live.has(mirrorName(null, "emulator-5554")));
});

test("herdr-device's requests: open shows the column at that device; mirror starts its scrcpy", async () => {
  const { w, watcher } = world();
  w.devices[""] = [["emulator-5554", "device"]];
  w.requests[""] = [`${nowSec()} open`, `${nowSec()} mirror emulator-5554`, `${nowSec()} mirror nope`, `${nowSec() - 999} open`];
  await watcher.pass(null, false);
  assert.equal(shows(w), 2);
  assert.ok(w.live.has(mirrorName(null, "emulator-5554")));
  assert.match(w.notes.at(-1).body, /No device nope/);
});

test("a remote machine's request is taken on its scan; its mirror goes through a tunnel first", async () => {
  const { w, io, watcher } = world({ machines: [{ name: "orangepi", state: "connected", target: "root@orangepi", via: false }] });
  w.devices.orangepi = [["R5CT", "device"]];
  w.requests.orangepi = [`${nowSec()} mirror R5CT`];
  await watcher.pass("orangepi", false);
  assert.deepEqual(w.shared.get(MIRRORS).map(m => [m.machine, m.serial]), [["orangepi", "R5CT"]]);
  assert.ok([...w.live].some(n => n.startsWith("vsd-t-")), "the tunnel first");
  assert.ok(!w.live.has(mirrorName("orangepi", "R5CT")));
  await watcher.pass("orangepi", false);
  await watcher.pass("orangepi", false);
  assert.ok(w.live.has(mirrorName("orangepi", "R5CT")), "scrcpy once the tunnel held a pass");
  await stopMirror(io, "orangepi", "R5CT");
  await watcher.pass("orangepi", false);
  assert.deepEqual([...w.live], [], "Stop ends scrcpy, then the tunnel");
});

test("nextCommand's open / mirror:<serial>", async () => {
  const { w, watcher } = world();
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  watcher.command("open", null);
  watcher.command("mirror:emulator-5554", null);
  watcher.command("bogus", null);
  assert.equal(shows(w), 2);
  assert.deepEqual(w.shared.get(MIRRORS).map(m => m.serial), ["emulator-5554"]);
});

test("an unreachable machine shows its error and keeps the rest listed; close ends only this mod's terminals", async () => {
  const { w, watcher } = world({ machines: [{ name: "nas", state: "connected", target: "nas", via: false }] });
  w.down = "nas";
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, true);
  const state = w.shared.get(STATE);
  assert.match(state.machines.find(m => m.name === "nas").error, /unreachable/);
  assert.equal(state.machines[0].devices.length, 1);
  w.live.add("vscode-link-12345678");
  w.live.add(mirrorName(null, "emulator-5554"));
  await watcher.close();
  assert.deepEqual([...w.live], ["vscode-link-12345678"]);
  assert.deepEqual(w.shared.get(MIRRORS), []);
});

test("after a restart, a mirror still running is taken over and one that ended is forgotten without a toast", async () => {
  const { w, watcher } = world();
  w.devices[""] = [["emulator-5554", "device"], ["emulator-5556", "device"]];
  w.shared.set(MIRRORS, [{ machine: null, serial: "emulator-5554", title: "a", started: 1, tries: 0 }, { machine: null, serial: "emulator-5556", title: "b", started: 1, tries: 0 }]);
  w.live.add(mirrorName(null, "emulator-5554"));
  await watcher.pass(null, false);
  assert.deepEqual(w.shared.get(MIRRORS).map(m => m.serial), ["emulator-5554"]);
  assert.deepEqual(w.notes, []);
  assert.ok(w.live.has(mirrorName(null, "emulator-5554")));
});

test("state publishes ffmpeg and scrcpy-server dependency status from DEPS_CHECK", async () => {
  const { w, watcher } = world();
  await watcher.pass(null, false);
  assert.deepEqual(w.shared.get(STATE).deps, { ffmpeg: true, scrcpy: true, scrcpyServer: true });
});

test("nextCommand open-tab opens Devices in a tab", async () => {
  const { w, watcher } = world();
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  watcher.command("open-tab", null);
  assert.deepEqual(w.runs.at(-1), ["tab.new", { name: "Devices", mod: "vscode-device", props: { tab: true } }]);
});

test("autoOpen + autoMirror does not set FOCUS for a device that is already being mirrored", async () => {
  const { w, watcher } = world({ settings: '{"device.autoOpen": true, "device.autoMirror": true}' });
  await watcher.pass(null, false);
  w.devices[""] = [["emulator-5554", "device"]];
  await watcher.pass(null, false);
  assert.equal(shows(w), 1);
  assert.deepEqual(w.shared.get(MIRRORS).map(m => m.serial), ["emulator-5554"]);
  assert.equal(w.shared.get(FOCUS), undefined);
});

test("watcher switches Android mirror resolution without dropping it, adopts suffixed terminals, and stopMirror kills suffixed terminals", async () => {
  const { w, io, watcher } = world();
  w.devices[""] = [["emulator-5554", "device"]];
  const name720 = mirrorName(null, "emulator-5554", 720);
  const name1440 = mirrorName(null, "emulator-5554", 1440);

  // Adopt a mirror already running with a resolution suffix
  w.shared.set(MIRRORS, [{ machine: null, serial: "emulator-5554", platform: "android", title: "Pixel 8", maxSize: 720, started: 1, tries: 0 }]);
  w.live.add(name720);
  await watcher.pass(null, false);
  assert.equal(w.shared.get(MIRRORS).length, 1);
  assert.ok(w.live.has(name720));

  // Switch maxSize to 1440 -> stops 720, starts 1440, keeps mirror
  w.shared.set(MIRRORS, [{ ...w.shared.get(MIRRORS)[0], maxSize: 1440 }]);
  await watcher.pass(null, false);
  assert.equal(w.shared.get(MIRRORS).length, 1);
  assert.equal(w.shared.get(MIRRORS)[0].maxSize, 1440);
  assert.ok(!w.live.has(name720), "old resolution terminal stopped");
  assert.ok(w.live.has(name1440), "new resolution terminal started");

  // stopMirror kills the suffixed terminal and clears MIRRORS
  await stopMirror(io, null, "emulator-5554");
  assert.deepEqual(w.shared.get(MIRRORS), []);
  assert.ok(!w.live.has(name1440), "suffixed terminal killed by stopMirror");
});

test("after initial adoption with no mirrors wanted or running, subsequent passes skip hc ls --json", async () => {
  const { w, watcher } = world();
  await watcher.pass(null, false);
  const lsCallsAfterFirst = w.calls.filter(c => c[0] === "ls").length;
  assert.equal(lsCallsAfterFirst, 1);

  await watcher.pass(null, false);
  await watcher.pass(null, false);
  const lsCallsAfterIdle = w.calls.filter(c => c[0] === "ls").length;
  assert.equal(lsCallsAfterIdle, 1);
});

test("missing dependencies are re-checked on subsequent passes until all are available", async () => {
  let depsCalls = 0;
  let depsStdout = "ffmpeg=0\nscrcpy=0\nserver=0\n";
  const shared = new Map();
  const io = {
    exec: async (_cmd, args) => {
      if (args?.[1]?.includes("command -v ffmpeg")) {
        depsCalls += 1;
        return { code: 0, stdout: depsStdout, stderr: "" };
      }
      return { code: 0, stdout: `${adbOut([])}@@end\n`, stderr: "" };
    },
    hc: async (args) => {
      if (args[0] === "machine") return { code: 0, stdout: JSON.stringify({ machines: [] }), stderr: "" };
      if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
      return { code: 1, stdout: "", stderr: "" };
    },
    run: () => {},
    notify: () => {},
    shared: (k) => shared.get(k),
    setShared: (k, v) => shared.set(k, v),
    appHome: () => "/tmp/herdr-home",
    readSettings: async () => "{}",
  };
  const watcher = createWatcher(io);

  await watcher.pass(null, false);
  assert.equal(depsCalls, 1);
  assert.deepEqual(shared.get(STATE).deps, { ffmpeg: false, scrcpy: false, scrcpyServer: false });

  depsStdout = "ffmpeg=1\nscrcpy=1\nserver=1\n";
  await watcher.pass(null, false);
  assert.equal(depsCalls, 2);
  assert.deepEqual(shared.get(STATE).deps, { ffmpeg: true, scrcpy: true, scrcpyServer: true });

  await watcher.pass(null, false);
  assert.equal(depsCalls, 2);
});
