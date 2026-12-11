// Asking the Devices column for something from a shell: bin/herdr-device (an agent, a build script, a hook; this
// computer or another machine) writes `<epoch seconds> <action> [serial]` into ~/.local/share/herdr-vscode/
// device-requests/<epoch>-<pid>.req, which the next scan of that machine takes (devices.js SCAN); on the computer
// running Herdr it can also say `herdr-app do vscode-device.open`, which nextCommand() gets. Pure rules, no Herdr
// imports, so node tests load them.

// What a request may ask: show the column (and that device's row), open in a tab, or open a device's mirror.
export const ACTIONS = ["open", "mirror", "open-tab"];
// adb serials (emulator-5554, R5CT…, 192.168.0.5:5555, adb-…._adb-tls-connect._tcp) and simulator UDIDs.
export const SERIAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// Requests older than this are dropped (a machine that was off for a while), in seconds.
export const MAX_AGE = 300;

// One request file's line, or null (unreadable, stale, from the future by more than a minute: a clock off).
export function parseRequest(line, nowSec) {
  const m = /^(\d{9,11}) ([\w-]+)(?: (\S+))?$/.exec(String(line ?? "").trim());
  if (!m) return null;
  const at = Number(m[1]);
  if (nowSec - at > MAX_AGE || at - nowSec > 60) return null;
  return checked(m[2], m[3]);
}

// A command from nextCommand() (keys.json, the palette, `herdr-app do vscode-device.<command>`): "open",
// "open:<serial>", "open-tab", "open-tab:<serial>", "mirror:<serial>"; null for anything else.
export function parseCommand(command) {
  const m = /^([\w-]+)(?::(.+))?$/.exec(String(command ?? "").trim());
  return m ? checked(m[1], m[2]) : null;
}

function checked(action, serial) {
  if (!ACTIONS.includes(action)) return null;
  if (serial !== undefined && !SERIAL.test(serial)) return null;
  if (action === "mirror" && !serial) return null;
  return { action, serial: serial ?? null };
}
