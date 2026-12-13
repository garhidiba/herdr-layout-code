// node --test mods/vscode-device/test/actions.test.mjs — the row's buttons (actions.js), each script run through a real
// sh against a stand-in adb / xcrun that records its arguments.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyCommand, powerCommand, rotateCommand, screenshotCommand, linkCommand, logArgv, shotName, simulatorCommand, tapCommand, swipeCommand, DEPS_CHECK, parseDepsCheck, SHOTS } from "../actions.js";

// adb records each call (one line per argument, calls separated by "--"); `shell settings get` answers 1; `exec-out
// screencap` writes PNG bytes, or nothing when SCREENCAP_FAIL is set. xcrun likewise.
function box() {
  const home = mkdtempSync(join(tmpdir(), "vsd-act-")), bin = join(home, "bin");
  mkdirSync(bin);
  const tool = (name, extra) => { writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" -- >> "$HOME/calls"\n${extra}\n`); chmodSync(join(bin, name), 0o755); };
  tool("adb", `case "$*" in *"settings get"*) printf '1\\r\\n';; *screencap*) [ -n "$SCREENCAP_FAIL" ] || printf 'PNGDATA';; esac`);
  tool("xcrun", `case "$*" in *screenshot*) for f; do :; done; printf 'PNGDATA' > "$f";; esac`);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  return {
    home, env,
    run: ([program, args], extra = {}) => spawnSync(program, args, { env: { ...env, ...extra }, encoding: "utf8" }),
    calls: () => existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8").split("--\n").filter(Boolean).map(c => c.trim().split("\n")) : [],
  };
}
const android = { platform: "android", serial: "192.168.0.10:5555" }, ios = { platform: "ios", serial: "A1B2C3D4-0000-1111-2222-333344445555" };

test("Home / Back / Recents / Power / Volume send their key events to that device", () => {
  const b = box();
  for (const k of ["home", "back", "recents", "power", "vol-up", "vol-down"]) assert.equal(b.run(keyCommand(android.serial, k)).status, 0);
  assert.deepEqual(
    b.calls(),
    ["KEYCODE_HOME", "KEYCODE_BACK", "KEYCODE_APP_SWITCH", "KEYCODE_POWER", "KEYCODE_VOLUME_UP", "KEYCODE_VOLUME_DOWN"]
      .map(code => ["-s", "192.168.0.10:5555", "shell", "input", "keyevent", code]),
  );
});

test("powerCommand shuts down emulators via emu kill and sends KEYCODE_POWER to physical devices", () => {
  const b = box();
  assert.equal(b.run(powerCommand("emulator-5554")).status, 0);
  assert.equal(b.run(powerCommand("192.168.0.10:5555")).status, 0);
  assert.deepEqual(b.calls(), [
    ["-s", "emulator-5554", "emu", "kill"],
    ["-s", "192.168.0.10:5555", "shell", "input", "keyevent", "KEYCODE_POWER"],
  ]);
});

test("Rotate turns auto-rotate off and rotates clockwise (right) or counter-clockwise (left)", () => {
  const b = box();
  assert.equal(b.run(rotateCommand("emulator-5554")).status, 0);
  assert.equal(b.run(rotateCommand("emulator-5554", "right")).status, 0);
  assert.equal(b.run(rotateCommand("emulator-5554", "left")).status, 0);
  const puts = b.calls().filter(c => c.includes("put"));
  assert.deepEqual(puts, [
    ["-s", "emulator-5554", "shell", "settings", "put", "system", "accelerometer_rotation", "0"],
    ["-s", "emulator-5554", "shell", "settings", "put", "system", "user_rotation", "2"],
    ["-s", "emulator-5554", "shell", "settings", "put", "system", "accelerometer_rotation", "0"],
    ["-s", "emulator-5554", "shell", "settings", "put", "system", "user_rotation", "2"],
    ["-s", "emulator-5554", "shell", "settings", "put", "system", "accelerometer_rotation", "0"],
    ["-s", "emulator-5554", "shell", "settings", "put", "system", "user_rotation", "0"],
  ]);
  const fixed = b.calls().filter(c => c.includes("fixed-to-user-rotation"));
  assert.deepEqual(fixed, [
    ["-s", "emulator-5554", "shell", "wm", "fixed-to-user-rotation", "enabled"],
    ["-s", "emulator-5554", "shell", "wm", "fixed-to-user-rotation", "enabled"],
    ["-s", "emulator-5554", "shell", "wm", "fixed-to-user-rotation", "enabled"],
  ]);
  const locks = b.calls().filter(c => c.includes("user-rotation"));
  assert.deepEqual(locks, [
    ["-s", "emulator-5554", "shell", "wm", "user-rotation", "lock", "2"],
    ["-s", "emulator-5554", "shell", "wm", "user-rotation", "lock", "2"],
    ["-s", "emulator-5554", "shell", "wm", "user-rotation", "lock", "0"],
  ]);
  const emuRotates = b.calls().filter(c => c.includes("emu") && c.includes("rotate"));
  assert.equal(emuRotates.length, 5, "right(1) + right(1) + left(3) emu rotate calls");
  const phys = box();
  assert.equal(phys.run(rotateCommand(android.serial, "right")).status, 0);
  assert.equal(phys.calls().filter(c => c.includes("emu")).length, 0, "physical device skips emu rotate");
});

test("a screenshot lands in device-shots and prints its path; a failed capture leaves nothing", () => {
  const b = box(), stamp = shotName(android.serial, new Date("2026-12-11T06:55:58.123Z"));
  assert.equal(stamp, "192.168.0.10_5555-20261211T065558");
  const r = b.run(screenshotCommand(android, stamp));
  assert.equal(r.status, 0);
  const file = join(b.home, SHOTS, `${stamp}.png`);
  assert.equal(r.stdout.trim(), file);
  assert.equal(readFileSync(file, "utf8"), "PNGDATA");
  const fail = b.run(screenshotCommand(android, "again"), { SCREENCAP_FAIL: "1" });
  assert.notEqual(fail.status, 0);
  assert.equal(fail.stdout, "");
  assert.deepEqual(readdirSync(join(b.home, SHOTS)), [`${stamp}.png`], "no temp file left");
  const sim = b.run(screenshotCommand(ios, "sim"));
  assert.equal(sim.status, 0);
  assert.equal(readFileSync(sim.stdout.trim(), "utf8"), "PNGDATA");
});

test("a deep link reaches the device's shell as one quoted URL, quotes and & included", () => {
  const b = box(), url = "myapp://open?id=1&name=it's $(touch pwned)";
  assert.equal(b.run(linkCommand(android, url)).status, 0);
  const [call] = b.calls();
  assert.deepEqual(call.slice(0, 3), ["-s", "192.168.0.10:5555", "shell"]);
  // What the device's sh would run: the URL as one word, unchanged.
  const line = call[3];
  const parsed = execFileSync("sh", ["-c", `set -- ${line}; for a; do printf '%s\\n' "$a"; done`], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(parsed, ["am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", url]);
  assert.equal(existsSync(join(b.home, "pwned")), false);
  assert.equal(b.run(linkCommand(ios, url)).status, 0);
  assert.deepEqual(b.calls()[1], ["simctl", "openurl", ios.serial, url]);
});

test("the log tab's argv and the Simulator app", () => {
  const b = box();
  const [program, ...args] = logArgv(android);
  assert.equal(b.run([program, args]).status, 0);
  assert.deepEqual(b.calls()[0], ["-s", "192.168.0.10:5555", "logcat", "-v", "color"]);
  assert.deepEqual(logArgv(ios).slice(-1), [ios.serial]);
  assert.deepEqual(simulatorCommand(ios.serial), ["open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", ios.serial]]);
});

test("tapCommand and swipeCommand send integer coordinates via adb input without shell injection", () => {
  const b = box();
  assert.equal(b.run(tapCommand(android.serial, 540.4, 1200.6)).status, 0);
  assert.equal(b.run(swipeCommand(android.serial, 100, 1500, 100, 500, 180)).status, 0);
  assert.deepEqual(b.calls(), [
    ["-s", "192.168.0.10:5555", "shell", "input", "tap", "540", "1201"],
    ["-s", "192.168.0.10:5555", "shell", "input", "swipe", "100", "1500", "100", "500", "180"],
  ]);
});

test("parseDepsCheck reads ffmpeg, scrcpy, and scrcpy-server availability", () => {
  assert.deepEqual(parseDepsCheck("ffmpeg=1\nscrcpy=1\nserver=1\n"), { ffmpeg: true, scrcpy: true, scrcpyServer: true });
  assert.deepEqual(parseDepsCheck("ffmpeg=0\nscrcpy=1\nserver=0\n"), { ffmpeg: false, scrcpy: true, scrcpyServer: false });
  assert.equal(DEPS_CHECK[0], "sh");
});
