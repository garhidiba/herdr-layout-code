// node --test mods/vscode-device/test/remote.test.mjs — embedded mirror streams and their -L ssh tunnels (remote.js):
// each pass compares wanted mirrors with live hc terminal names; stream/popout sh scripts run against stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fnv,
  frameDirKey,
  mirrorName,
  tunnelName,
  parseTunnel,
  pickPorts,
  sshAddress,
  tunnelArgv,
  mirrorArgv,
  popoutArgv,
  hcRunArgs,
  mirrorReach,
  planMirrors,
  VIDEO_PORTS,
  GRACE,
  TUNNEL_TRIES,
} from "../remote.js";

const machine = (name, extra = {}) => ({ name, state: "connected", target: `root@${name}`, via: false, ...extra });
const MACHINES = [machine("orangepi"), machine("fly", { via: true, target: "fly ssh console" }), machine("nas", { state: "unreachable" })];
const scanOf = (...serials) => ({ devices: serials.map(serial => ({ platform: "android", serial, state: "device" })) });
const iosScanOf = (...serials) => ({ devices: serials.map(serial => ({ platform: "ios", serial, state: "booted" })) });
const want = (machine, serial, extra = {}) => ({ machine, serial, platform: "android", title: `${serial} (${machine ?? "this computer"})`, ...extra });
const DEPS_OK = { ffmpeg: true, scrcpy: true, scrcpyServer: true };
const base = { machines: MACHINES, deps: DEPS_OK, appHome: "/app", ports: () => [23456, 51230] };

test("names: hc's 1-32 a-z 0-9 - _, one per device and per machine, the tunnel's ports read back", () => {
  for (const n of [mirrorName(null, "emulator-5554"), mirrorName("Ünïcode machine.local", "192.168.0.10:5555"), tunnelName("orangepi", 23456, 51230)]) assert.match(n, /^[a-z0-9_-]{1,32}$/);
  assert.notEqual(mirrorName(null, "emulator-5554"), mirrorName("orangepi", "emulator-5554"));
  assert.deepEqual(parseTunnel(tunnelName("orangepi", 23456, 51230)), { hash: fnv("orangepi"), adb: 23456, video: 51230 });
  assert.equal(parseTunnel(mirrorName(null, "x")), null);
  const utf8 = (s) => { let h = 0x811c9dc5; for (const c of new TextEncoder().encode(s)) h = Math.imul(h ^ c, 0x01000193) >>> 0; return h.toString(16).padStart(8, "0"); };
  const expected = utf8("한글 machine"), saved = globalThis.TextEncoder;
  delete globalThis.TextEncoder;
  try { assert.equal(fnv("한글 machine"), expected, "FNV-1a over UTF-8 without TextEncoder (Herdr's QuickJS has none)"); } finally { globalThis.TextEncoder = saved; }
  const [adb, video] = pickPorts(() => 0.999999);
  assert.ok(adb < 50000 && video + VIDEO_PORTS - 1 <= 65535);
});

test("the tunnel uses only -L forwards (adb + stream ports, no -R), ssh never prompting; user@host:port split", () => {
  assert.deepEqual(sshAddress("root@10.0.0.2:2222"), ["-p", "2222", "root@10.0.0.2"]);
  assert.deepEqual(sshAddress("orangepi"), ["orangepi"]);
  const argv = tunnelArgv("root@orangepi", 23456, 51230);
  assert.equal(argv[0], "ssh");
  for (const o of ["BatchMode=yes", "ExitOnForwardFailure=yes", "ServerAliveInterval=15", "Compression=no"]) assert.ok(argv.includes(o), o);
  assert.ok(argv.includes("127.0.0.1:23456:127.0.0.1:5037"));
  assert.ok(argv.includes("127.0.0.1:51230:127.0.0.1:51230"));
  assert.ok(argv.includes(`127.0.0.1:${51230 + VIDEO_PORTS - 1}:127.0.0.1:${51230 + VIDEO_PORTS - 1}`));
  assert.equal(argv.filter(a => a === "-R").length, 0, "no reverse tunnel needed");
  assert.equal(argv.filter(a => a === "-L").length, 1 + VIDEO_PORTS);
  assert.equal(argv.at(-1), "root@orangepi");
  assert.deepEqual(hcRunArgs("vsd-t-x", ["ssh"]), ["run", "--bg", "--no-parent", "--rm", "--name", "vsd-t-x", "--", "ssh"]);
});

test("what can be mirrored here, and why not (ffmpeg, scrcpy-server, remote, ios)", () => {
  const row = (n) => MACHINES.find(m => m.name === n);
  assert.deepEqual(mirrorReach(null, null, DEPS_OK), { ok: true, why: null });
  assert.match(mirrorReach(null, null, { ffmpeg: false, scrcpy: true, scrcpyServer: true }).why, /ffmpeg/);
  assert.match(mirrorReach(null, null, { ffmpeg: true, scrcpy: true, scrcpyServer: false }).why, /scrcpy/);
  assert.match(mirrorReach(null, null, { ffmpeg: false, scrcpy: false, scrcpyServer: false }).why, /ffmpeg/);
  assert.match(mirrorReach(null, null, false).why, /scrcpy/);
  assert.equal(mirrorReach("orangepi", row("orangepi"), DEPS_OK).ok, true);
  assert.match(mirrorReach("fly", row("fly"), DEPS_OK).why, /through a command/);
  assert.match(mirrorReach("nas", row("nas"), DEPS_OK).why, /isn't connected/);
  assert.equal(mirrorReach("orangepi", row("orangepi"), DEPS_OK, "ios").ok, true);
  assert.equal(mirrorReach("orangepi", row("orangepi"), { ffmpeg: false, scrcpy: false, scrcpyServer: false }, "ios").ok, true);
  assert.match(mirrorReach("fly", row("fly"), DEPS_OK, "ios").why, /through a command/);
  assert.match(mirrorReach("nas", row("nas"), DEPS_OK, "ios").why, /isn't connected/);
  assert.equal(mirrorReach(null, null, null, "ios").ok, true);
});

test("a local Android mirror starts stream-android.mjs once, stays while live, and is dropped once it ends", () => {
  const name = mirrorName(null, "emulator-5554"), scans = { "": scanOf("emulator-5554") };
  const p1 = planMirrors({ ...base, wanted: [want(null, "emulator-5554")], scans, running: new Set(), now: 1000 });
  assert.deepEqual(p1.start.map(s => s.name), [name]);
  assert.equal(p1.start[0].argv[4], "/app/mods/vscode-device/bin/stream-android.mjs");
  assert.equal(p1.start[0].argv[5], "emulator-5554");
  assert.equal(p1.start[0].argv[6], `/app/mods/vscode-device/.frames/${frameDirKey(null, "emulator-5554")}`);
  assert.equal(p1.start[0].argv[8], "");
  const p2 = planMirrors({ ...base, wanted: p1.wanted, scans, running: new Set(), now: 2000 });
  assert.deepEqual(p2.start, [], "hc run hasn't shown it yet: wait");
  const p3 = planMirrors({ ...base, wanted: p2.wanted, scans, running: new Set([name]), now: 4000 });
  assert.deepEqual([p3.start, p3.stop, p3.wanted.length], [[], [], 1]);
  const p4 = planMirrors({ ...base, wanted: p3.wanted, scans, running: new Set(), before: new Set([name]), now: 1000 + GRACE + 1 });
  assert.deepEqual(p4.dropped.map(d => d.why), ["closed"]);
  assert.deepEqual(p4.start, []);
});

test("a local iOS simulator starts stream-ios.mjs without needing scrcpy or ffmpeg", () => {
  const name = mirrorName(null, "SIM-1"), scans = { "": iosScanOf("SIM-1") };
  const p1 = planMirrors({
    ...base,
    deps: { ffmpeg: false, scrcpy: false, scrcpyServer: false },
    wanted: [want(null, "SIM-1", { platform: "ios" })],
    scans,
    running: new Set(),
    now: 1000,
  });
  assert.deepEqual(p1.start.map(s => s.name), [name]);
  assert.equal(p1.start[0].argv[4], "/app/mods/vscode-device/bin/stream-ios.mjs");
  assert.equal(p1.start[0].argv[5], "SIM-1");
  assert.equal(p1.start[0].argv[6], `/app/mods/vscode-device/.frames/${frameDirKey(null, "SIM-1")}`);
});

test("a remote iOS simulator starts stream-ios.mjs directly with --ssh-target without an adb tunnel", () => {
  const name = mirrorName("orangepi", "SIM-1"), scans = { orangepi: iosScanOf("SIM-1") };
  const strayTunnel = tunnelName("orangepi", 23456, 51230);
  const p = planMirrors({
    ...base,
    deps: { ffmpeg: false, scrcpy: false, scrcpyServer: false },
    wanted: [want("orangepi", "SIM-1", { platform: "ios", deviceName: "iPhone 15" })],
    scans,
    running: new Set([strayTunnel]),
    before: new Set([strayTunnel]),
    now: 1000,
  });
  assert.deepEqual(p.start.map(s => s.name), [name]);
  assert.deepEqual(p.stop, [strayTunnel]);
  assert.equal(p.start[0].argv[4], "/app/mods/vscode-device/bin/stream-ios.mjs");
  assert.equal(p.start[0].argv[5], "SIM-1");
  assert.equal(p.start[0].argv[6], `/app/mods/vscode-device/.frames/${frameDirKey("orangepi", "SIM-1")}`);
  assert.equal(p.start[0].argv[7], "iPhone 15");
  assert.equal(p.start[0].argv[8], "1080");
  assert.equal(p.start[0].argv[9], "root@orangepi");
});

test("a mirror that never shows is dropped as failed, not retried forever", () => {
  const scans = { "": scanOf("emulator-5554") };
  const p1 = planMirrors({ ...base, wanted: [want(null, "emulator-5554")], scans, running: new Set(), now: 1000 });
  const p2 = planMirrors({ ...base, wanted: p1.wanted, scans, running: new Set(), now: 1000 + GRACE + 1 });
  assert.deepEqual(p2.dropped.map(d => d.why), ["failed"]);
});

test("a remote mirror: the -L tunnel first, stream-android.mjs once the tunnel was live a pass, through its ports", () => {
  const scans = { orangepi: scanOf("R5CT") }, w = [want("orangepi", "R5CT")];
  const p1 = planMirrors({ ...base, wanted: w, scans, running: new Set(), now: 0 });
  const tunnel = tunnelName("orangepi", 23456, 51230);
  assert.deepEqual(p1.start.map(s => s.name), [tunnel]);
  assert.deepEqual(p1.start[0].argv, tunnelArgv("root@orangepi", 23456, 51230));
  const p2 = planMirrors({ ...base, wanted: p1.wanted, scans, running: new Set([tunnel]), now: 3000 });
  assert.deepEqual(p2.start, [], "the tunnel just showed: give ssh a pass to connect");
  const p3 = planMirrors({ ...base, wanted: p2.wanted, scans, running: new Set([tunnel]), before: new Set([tunnel]), now: 6000 });
  assert.deepEqual(p3.start.map(s => s.name), [mirrorName("orangepi", "R5CT")]);
  assert.deepEqual(p3.start[0].argv.slice(4), [
    "/app/mods/vscode-device/bin/stream-android.mjs",
    "R5CT",
    `/app/mods/vscode-device/.frames/${frameDirKey("orangepi", "R5CT")}`,
    "51230",
    "tcp:127.0.0.1:23456",
    "1080",
  ]);
  const m = mirrorName("orangepi", "R5CT"), live = new Set([tunnel, m]);
  const p4 = planMirrors({ ...base, wanted: p3.wanted, scans, running: live, before: live, now: 9000 });
  assert.deepEqual([p4.start, p4.stop], [[], []]);
  const p5 = planMirrors({ ...base, wanted: [], scans, running: live, before: live, now: 12000 });
  assert.deepEqual(p5.stop.sort(), [m, tunnel].sort());
});

test("a dropped tunnel ends its stream and starts again with new ports; the mirror follows", () => {
  const scans = { orangepi: scanOf("R5CT") }, m = mirrorName("orangepi", "R5CT"), old = tunnelName("orangepi", 23456, 51230);
  const wanted = [want("orangepi", "R5CT", { started: 5000 })];
  const p = planMirrors({ ...base, ports: () => [34567, 52000], wanted, scans, running: new Set([m]), before: new Set([m, old]), now: 20000 });
  assert.deepEqual(p.stop, [m]);
  assert.deepEqual(p.start.map(s => s.name), [tunnelName("orangepi", 34567, 52000)]);
  assert.equal(p.wanted[0].started, 0);
});

test("a tunnel that keeps failing (no key, host down) gives up after a few tries", () => {
  let wanted = [want("orangepi", "R5CT")];
  const scans = { orangepi: scanOf("R5CT") };
  for (let i = 0; i < TUNNEL_TRIES; i++) wanted = planMirrors({ ...base, wanted, scans, running: new Set(), now: i * 3000 }).wanted;
  const last = planMirrors({ ...base, wanted, scans, running: new Set(), now: 99999 });
  assert.deepEqual([last.start, last.dropped.map(d => d.why)], [[], ["failed"]]);
});

test("two mirrors on one machine share one tunnel with distinct forwarded stream ports; a second tunnel is ended", () => {
  const scans = { orangepi: scanOf("A", "B") };
  const p = planMirrors({ ...base, wanted: [want("orangepi", "A"), want("orangepi", "B")], scans, running: new Set(), now: 0 });
  assert.equal(p.start.length, 1);
  const t1 = tunnelName("orangepi", 23456, 51230), t2 = tunnelName("orangepi", 34567, 52000);
  const q = planMirrors({ ...base, wanted: p.wanted, scans, running: new Set([t1, t2]), before: new Set([t1, t2]), now: 3000 });
  assert.deepEqual(q.stop, [t2]);
  assert.equal(q.start.length, 2);
  assert.deepEqual(q.start.map(s => s.argv[7]), ["51230", "51231"]);
});

test("devices that left, machines out of reach, and leftovers from before a reload", () => {
  const leftover = mirrorName(null, "emulator-5556"), strayTunnel = tunnelName("nas", 20000, 50000);
  const p = planMirrors({
    ...base,
    wanted: [want(null, "emulator-5554"), want("fly", "X"), want("nas", "Y"), want("orangepi", "Z")],
    scans: { "": scanOf(), fly: scanOf("X"), orangepi: { error: "timeout" } },
    running: new Set([leftover, strayTunnel, "vscode-link-12345678"]),
    now: 0,
  });
  assert.deepEqual(p.dropped.map(d => [d.serial, d.why]), [["emulator-5554", "gone"], ["X", "unreachable"], ["Y", "unreachable"]]);
  assert.deepEqual(p.wanted.map(w => w.serial), ["Z"]);
  assert.deepEqual(p.stop.sort(), [leftover, strayTunnel].sort());
  assert.equal(planMirrors({ ...base, deps: { ffmpeg: false, scrcpy: true, scrcpyServer: true }, wanted: [want(null, "emulator-5554")], scans: {}, running: new Set(), now: 0 }).dropped[0].why, "unreachable");
});

test("stream and popout sh scripts pass all arguments safely without shell interpretation", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsd-mirror-")), bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/node-args"\n`);
  chmodSync(join(bin, "node"), 0o755);
  writeFileSync(join(bin, "scrcpy"), `#!/bin/sh\nprintf '%s\\n' "ADB_SERVER_SOCKET=\${ADB_SERVER_SOCKET-unset}" "$@" > "$HOME/scrcpy-args"\n`);
  chmodSync(join(bin, "scrcpy"), 0o755);
  const env = { HOME: dir, PATH: `${bin}:/usr/bin:/bin` };
  const runArgv = (argv, out) => { execFileSync(argv[0], argv.slice(1), { env }); return readFileSync(join(dir, out), "utf8").trim().split("\n"); };

  assert.deepEqual(
    runArgv(mirrorArgv("emulator-5554", "/tmp/out $(touch pwn)", { platform: "android", appHome: "/app", port: 27183, tunnel: null }), "node-args"),
    ["/app/mods/vscode-device/bin/stream-android.mjs", "--serial", "emulator-5554", "--out-dir", "/tmp/out $(touch pwn)", "--port", "27183", "--max-size", "1080"],
  );
  assert.deepEqual(
    runArgv(mirrorArgv("R5CT", "/tmp/out", { platform: "android", appHome: "/app", port: 51230, tunnel: { adb: 23456, video: 51230 }, maxSize: 1440 }), "node-args"),
    ["/app/mods/vscode-device/bin/stream-android.mjs", "--serial", "R5CT", "--out-dir", "/tmp/out", "--port", "51230", "--max-size", "1440", "--adb-socket", "tcp:127.0.0.1:23456"],
  );
  assert.deepEqual(
    runArgv(mirrorArgv("SIM-1", "/tmp/out", { platform: "ios", appHome: "/app" }), "node-args"),
    ["/app/mods/vscode-device/bin/stream-ios.mjs", "--udid", "SIM-1", "--out-dir", "/tmp/out"],
  );
  assert.deepEqual(
    runArgv(mirrorArgv("SIM-1", "/tmp/out", { platform: "ios", appHome: "/app", title: "iPhone $(touch pwn) \"15\"", maxSize: 1440, sshTarget: "root@mac-studio" }), "node-args"),
    ["/app/mods/vscode-device/bin/stream-ios.mjs", "--udid", "SIM-1", "--out-dir", "/tmp/out", "--title", "iPhone $(touch pwn) \"15\"", "--max-size", "1440", "--ssh-target", "root@mac-studio"],
  );
  assert.deepEqual(
    runArgv(popoutArgv("emulator-5554", "Pixel's $(touch x) \"7\"", null), "scrcpy-args"),
    ["ADB_SERVER_SOCKET=unset", "-s", "emulator-5554", "--window-title", "Pixel's $(touch x) \"7\""],
  );
  assert.deepEqual(
    runArgv(popoutArgv("192.168.0.10:5555", "t", { adb: 23456, video: 51230 }), "scrcpy-args"),
    ["ADB_SERVER_SOCKET=tcp:127.0.0.1:23456", "-s", "192.168.0.10:5555", "--window-title", "t", "--tunnel-forward", "--port", `51230:${51230 + VIDEO_PORTS - 1}`],
  );
});

test("adaptive resolution: mirrorName appends maxSize suffix and planMirrors switches streams without dropping the mirror", () => {
  const baseName = mirrorName(null, "emulator-5554");
  const name720 = mirrorName(null, "emulator-5554", 720);
  const name1440 = mirrorName(null, "emulator-5554", 1440);
  assert.equal(name720, `${baseName}-720`);
  assert.equal(name1440, `${baseName}-1440`);
  assert.match(name1440, /^[a-z0-9_-]{1,32}$/);

  const scans = { "": scanOf("emulator-5554") };
  // Running at 720 for well past GRACE, then maxSize changes to 1440
  const running = new Set([name720]);
  const wanted = [want(null, "emulator-5554", { maxSize: 1440, started: 1000 })];
  const p = planMirrors({ ...base, wanted, scans, running, before: running, now: 1000 + GRACE + 5000 });
  assert.deepEqual(p.dropped, [], "resolution switch must not drop the mirror as closed/failed");
  assert.deepEqual(p.stop, [name720]);
  assert.deepEqual(p.start.map(s => s.name), [name1440]);
  assert.equal(p.start[0].argv[9], "1440");
  assert.equal(p.wanted.length, 1);
  assert.equal(p.wanted[0].maxSize, 1440);
  assert.equal(p.wanted[0].started, 1000 + GRACE + 5000);
});
