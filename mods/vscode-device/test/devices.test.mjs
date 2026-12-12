// node --test mods/vscode-device/test/devices.test.mjs — what the Devices column lists (devices.js), read by SCAN run
// through a real sh with stand-in adb / xcrun / uname.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCAN, REQUESTS, parseAdb, parseSimctl, parseScan, isReady, deviceKey, keyParts, arrivals, deviceName, deviceKind, stateNote } from "../devices.js";

const ADB = `List of devices attached
emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1
R5CT1234ABC            unauthorized usb:1-1 transport_id:2
192.168.0.10:5555      device product:panther model:Pixel_7 device:panther transport_id:3
0123456789             no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html] usb:1-2
`;
const SIMCTL = JSON.stringify({ devices: {
  "com.apple.CoreSimulator.SimRuntime.iOS-17-5": [{ udid: "A1B2C3D4-0000-1111-2222-333344445555", name: "iPhone 15", state: "Booted" }],
  "com.apple.CoreSimulator.SimRuntime.watchOS-10-0": [{ udid: "W", name: "Watch", state: "Shutdown" }],
} });

test("adb's rows: serial, state, model without underscores, emulators told from devices", () => {
  const list = parseAdb(ADB);
  assert.deepEqual(list.map(d => [d.serial, d.state, d.model, d.emulator]), [
    ["emulator-5554", "device", "sdk gphone64 arm64", true],
    ["R5CT1234ABC", "unauthorized", null, false],
    ["192.168.0.10:5555", "device", "Pixel 7", false],
    ["0123456789", "no permissions", null, false],
  ]);
  assert.deepEqual(parseAdb("* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\n\n"), []);
  assert.deepEqual(parseAdb(null), []);
});

test("booted simulators only, their runtime read as a version", () => {
  assert.deepEqual(parseSimctl(SIMCTL), [{ platform: "ios", serial: "A1B2C3D4-0000-1111-2222-333344445555", state: "booted", model: "iPhone 15", runtime: "iOS 17.5", emulator: true }]);
  assert.deepEqual(parseSimctl("xcrun: error: unable to find utility \"simctl\""), []);
});

test("a scan's sections; one cut short reads as nothing", () => {
  const out = `@@adb\n${ADB}@@ios\n${SIMCTL}\n@@req\n1765400000 open\n@@end\n`;
  const scan = parseScan(out);
  assert.equal(scan.adb, "ok");
  assert.equal(scan.devices.length, 5);
  assert.deepEqual(scan.requests, ["1765400000 open"]);
  assert.equal(parseScan("@@adb\n@@missing\n@@ios\n@@req\n@@end").adb, "missing");
  assert.equal(parseScan(`@@adb\n${ADB}`), null, "the machine went away mid-scan");
});

test("arrivals: the first pass takes stock; later ones name the devices that just became ready", () => {
  const scan = (devices) => ({ devices });
  const emu = { serial: "emulator-5554", state: "device" }, sim = { serial: "SIM", state: "booted" };
  const first = arrivals(null, { "": scan([emu]) });
  assert.deepEqual(first.fresh, []);
  const second = arrivals(first.now, { "": scan([emu]), orangepi: scan([{ serial: "R5", state: "unauthorized" }]) });
  assert.deepEqual(second.fresh, [], "unauthorized isn't ready");
  const third = arrivals(second.now, { "": scan([emu, sim]), orangepi: scan([{ serial: "R5", state: "device" }]) });
  assert.deepEqual(third.fresh, [deviceKey(null, "SIM"), deviceKey("orangepi", "R5")]);
  assert.deepEqual(keyParts(deviceKey("orangepi", "R5")), { machine: "orangepi", serial: "R5" });
  assert.deepEqual(keyParts(deviceKey(null, "192.168.0.10:5555")), { machine: null, serial: "192.168.0.10:5555" });
  assert.equal(isReady({ state: "offline" }), false);
});

test("what a row says", () => {
  const [emu, usb, wifi, perm] = parseAdb(ADB), [sim] = parseSimctl(SIMCTL);
  assert.deepEqual([emu, usb, wifi, sim].map(deviceKind), ["Emulator", "Device · USB", "Device · Wi-Fi", "Simulator · iOS 17.5"]);
  assert.equal(deviceName(usb), "R5CT1234ABC");
  assert.equal(stateNote(usb), "Allow USB debugging on the device");
  assert.equal(stateNote(perm), "No permission (udev rules)");
  assert.equal(stateNote(emu), null);
});

// A temp $HOME and a bin of stand-ins, first on PATH.
function sandbox(tools) {
  const home = mkdtempSync(join(tmpdir(), "vsd-home-")), bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(tools)) { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); }
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  return { home, env, scan: () => parseScan(execFileSync("sh", ["-c", SCAN], { env, encoding: "utf8" })) };
}

test("SCAN through a real sh: adb's and simctl's lists and the request files, each taken once", () => {
  const box = sandbox({ adb: `[ "$1" = devices ] && cat <<'EOF'\n${ADB}EOF`, uname: "echo Darwin", xcrun: `cat <<'EOF'\n${SIMCTL}\nEOF` });
  const dir = join(box.home, REQUESTS);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "1-1.req"), "1765400000 open\n");
  writeFileSync(join(dir, "2-2.req"), "1765400001 mirror emulator-5554\nsecond line ignored\n");
  writeFileSync(join(dir, "3-3.req.tmp"), "1765400002 open\n");
  const scan = box.scan();
  assert.equal(scan.devices.filter(d => d.platform === "android").length, 4);
  assert.equal(scan.devices.filter(d => d.platform === "ios").length, 1);
  assert.deepEqual(scan.requests, ["1765400000 open", "1765400001 mirror emulator-5554"]);
  assert.deepEqual(readdirSync(dir), ["3-3.req.tmp"], "taken files are gone; one still being written is left");
  assert.deepEqual(box.scan().requests, []);
});

test("SCAN on a machine without adb, or not a Mac, says so and lists nothing", () => {
  const box = sandbox({ uname: "echo Linux", xcrun: "echo should-not-run; exit 1" });
  const scan = box.scan();
  assert.equal(scan.adb, "missing");
  assert.deepEqual(scan.devices, []);
});

test("SCAN discovers adb under ANDROID_HOME/sdk/platform-tools", () => {
  const box = sandbox({ uname: "echo Linux" });
  const sdkParent = join(box.home, "custom-android");
  const pt = join(sdkParent, "sdk", "platform-tools");
  mkdirSync(pt, { recursive: true });
  writeFileSync(join(pt, "adb"), `#!/bin/sh\n[ "$1" = devices ] && cat <<'EOF'\n${ADB}EOF\n`);
  chmodSync(join(pt, "adb"), 0o755);
  const scan = parseScan(execFileSync("sh", ["-c", SCAN], { env: { ...box.env, ANDROID_HOME: sdkParent }, encoding: "utf8" }));
  assert.equal(scan.adb, "ok");
  assert.equal(scan.devices.length, 4);
});

test("SCAN discovers adb from ANDROID_HOME in ~/.zshrc when env has no ANDROID_HOME", () => {
  const box = sandbox({ uname: "echo Linux" });
  const sdkParent = join(box.home, "rc-android");
  const pt = join(sdkParent, "sdk", "platform-tools");
  mkdirSync(pt, { recursive: true });
  writeFileSync(join(pt, "adb"), `#!/bin/sh\n[ "$1" = devices ] && cat <<'EOF'\n${ADB}EOF\n`);
  chmodSync(join(pt, "adb"), 0o755);
  writeFileSync(join(box.home, ".zshrc"), `# export ANDROID_HOME="/nonexistent"\nexport ANDROID_HOME="${sdkParent}" # comment\n`);
  const scan = box.scan();
  assert.equal(scan.adb, "ok");
  assert.equal(scan.devices[0]?.serial, "emulator-5554");
});
