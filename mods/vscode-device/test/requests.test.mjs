// node --test mods/vscode-device/test/requests.test.mjs — asking the Devices column from a shell (requests.js,
// bin/herdr-device), the script run for real under a temp $HOME, its files read back by SCAN.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRequest, parseCommand } from "../requests.js";
import { SCAN, REQUESTS, parseScan } from "../devices.js";

const SCRIPT = new URL("../bin/herdr-device", import.meta.url).pathname;
const NOW = 1765400000;

test("a request line: open with or without a serial, mirror with one", () => {
  assert.deepEqual(parseRequest(`${NOW} open`, NOW), { action: "open", serial: null });
  assert.deepEqual(parseRequest(`${NOW} open emulator-5554`, NOW + 5), { action: "open", serial: "emulator-5554" });
  assert.deepEqual(parseRequest(`${NOW} mirror 192.168.0.10:5555`, NOW), { action: "mirror", serial: "192.168.0.10:5555" });
  assert.equal(parseRequest(`${NOW} mirror`, NOW), null, "mirror needs a device");
  assert.equal(parseRequest(`${NOW} reboot emulator-5554`, NOW), null);
  assert.equal(parseRequest(`${NOW} open -s`, NOW), null);
  assert.equal(parseRequest(`${NOW} open a;rm`, NOW), null);
  assert.equal(parseRequest(`${NOW - 301} open`, NOW), null, "stale");
  assert.equal(parseRequest(`${NOW + 120} open`, NOW), null, "from a clock far ahead");
  assert.equal(parseRequest("garbage", NOW), null);
});

test("a command from nextCommand()", () => {
  assert.deepEqual(parseCommand("open"), { action: "open", serial: null });
  assert.deepEqual(parseCommand("open:A1B2C3D4-0000-1111-2222-333344445555"), { action: "open", serial: "A1B2C3D4-0000-1111-2222-333344445555" });
  assert.deepEqual(parseCommand("mirror:emulator-5554"), { action: "mirror", serial: "emulator-5554" });
  assert.deepEqual(parseCommand("open-tab"), { action: "open-tab", serial: null });
  assert.deepEqual(parseCommand("open-tab:emulator-5554"), { action: "open-tab", serial: "emulator-5554" });
  assert.equal(parseCommand("mirror"), null);
  assert.equal(parseCommand("focus"), null);
});

function home({ herdrApp } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vsd-req-")), bin = join(dir, "bin");
  mkdirSync(bin);
  if (herdrApp !== undefined) { writeFileSync(join(bin, "herdr-app"), `#!/bin/sh\necho "$@" >> "$HOME/app-calls"\n${herdrApp}\n`); chmodSync(join(bin, "herdr-app"), 0o755); }
  return { dir, env: { HOME: dir, PATH: `${bin}:/usr/bin:/bin` } };
}
const run = (h, ...args) => spawnSync("sh", [SCRIPT, ...args], { env: h.env, encoding: "utf8" });
const taken = (h) => parseScan(execFileSync("sh", ["-c", SCAN], { env: h.env, encoding: "utf8" })).requests;

test("herdr-device leaves a request that the next scan of that machine takes, once", () => {
  const h = home();
  assert.equal(run(h, "mirror", "emulator-5554").status, 0);
  assert.equal(run(h, "open").status, 0);
  const lines = taken(h);
  assert.equal(lines.length, 2);
  const now = Math.floor(Date.now() / 1000);
  assert.deepEqual(lines.map(l => parseRequest(l, now)).sort((a, b) => a.action.localeCompare(b.action)),
    [{ action: "mirror", serial: "emulator-5554" }, { action: "open", serial: null }]);
  assert.deepEqual(readdirSync(join(h.dir, REQUESTS)), [], "no temp file left");
  assert.deepEqual(taken(h), []);
});

test("herdr-device refuses what isn't a request, and writes nothing", () => {
  const h = home();
  for (const args of [[], ["mirror"], ["reboot", "x"], ["open", "-rf"], ["open", "a b"], ["mirror", "$(touch pwned)"]]) assert.equal(run(h, ...args).status, 2, args.join(" "));
  assert.equal(existsSync(join(h.dir, REQUESTS)), false);
  assert.equal(existsSync(join(h.dir, "pwned")), false);
});

test("on the computer running Herdr a plain open goes through herdr-app; a failing herdr-app falls back to the file", () => {
  const ok = home({ herdrApp: "exit 0" });
  assert.equal(run(ok, "open").status, 0);
  assert.deepEqual(taken(ok), []);
  assert.equal(execFileSync("cat", [join(ok.dir, "app-calls")], { encoding: "utf8" }), "do vscode-device.open\n");
  // A serial always goes through the file (a mod command takes no arguments).
  assert.equal(run(ok, "open", "emulator-5554").status, 0);
  assert.equal(taken(ok).length, 1);
  const down = home({ herdrApp: "exit 1" });
  assert.equal(run(down, "open").status, 0);
  assert.equal(taken(down).length, 1);
});

test("the Claude Code hook asks for the column after a device command, and only then, never failing", () => {
  const HOOK = new URL("../agents/post-tool-use.sh", import.meta.url).pathname;
  const h = home();
  const hook = (command) => spawnSync("sh", [HOOK], { env: { ...h.env, PATH: `${h.env.PATH}:${process.env.PATH}`, HERDR_DEVICE_NO_APP: "1" }, encoding: "utf8",
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout: "flutter run" } }) });
  for (const c of ["ls -la", "git commit -m 'emulators'", "cat flutter.txt"]) { assert.equal(hook(c).status, 0); assert.deepEqual(taken(h), [], c); }
  for (const c of ["emulator -avd Pixel_8 &", "xcrun simctl boot 'iPhone 15'", "cd app && flutter run -d emulator-5554", "./gradlew :app:installDebug", "./gradlew installDebug",
    "adb -s R5CT install app.apk", "npx expo run:android", "npx react-native run-ios"]) {
    const r = hook(c);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "", "silent");
    assert.equal(taken(h).length, 1, c);
  }
});
