// The Devices column's buttons as commands: each a [program, args] for exec on the device's machine (null: this
// computer), the device's serial and any text always passed as "$1"/"$2" to a fixed sh script, never pasted into one.
// Pure rules, no Herdr imports.
import { TOOLS_PATH } from "./devices.js";

const sh = (script, ...args) => ["sh", ["-c", `${TOOLS_PATH}\n${script}`, "herdr-vscode", ...args]];

// Android keys (KeyEvent codes) the stage rail and row buttons send.
export const KEYS = {
  home: "KEYCODE_HOME",
  back: "KEYCODE_BACK",
  recents: "KEYCODE_APP_SWITCH",
  power: "KEYCODE_POWER",
  "vol-up": "KEYCODE_VOLUME_UP",
  "vol-down": "KEYCODE_VOLUME_DOWN",
};
export const KEYCODES = KEYS;
export const keyCommand = (serial, key) => sh('exec adb -s "$1" shell input keyevent "$2"', serial, KEYS[key]);
export const powerCommand = (serial) => /^emulator-/.test(String(serial ?? ""))
  ? sh('exec adb -s "$1" emu kill', serial)
  : keyCommand(serial, "power");

// A quarter turn clockwise ("right", +1) or counter-clockwise ("left", +3): auto-rotate off, then the next rotation (0-3).
// On Android emulators (`emulator-*`), also send `adb emu rotate` so the emulator window itself rotates.
export const rotateCommand = (serial, dir = "right") => sh(`r=$(adb -s "$1" shell settings get system user_rotation 2>/dev/null | tr -cd 0-9)
n=$(( (\${r:-0} + $2) % 4 ))
adb -s "$1" shell settings put system accelerometer_rotation 0 &&
adb -s "$1" shell settings put system user_rotation "$n" &&
(adb -s "$1" shell wm fixed-to-user-rotation enabled >/dev/null 2>&1 || true) &&
(adb -s "$1" shell wm user-rotation lock "$n" >/dev/null 2>&1 || true) &&
case "$1" in
  emulator-*)
    i=0
    while [ "$i" -lt "$2" ]; do
      adb -s "$1" emu rotate >/dev/null 2>&1 || break
      i=$((i + 1))
    done ;;
esac`, serial, dir === "left" ? "3" : "1");

// Screenshots go to ~/.local/share/herdr-vscode/device-shots/ on the device's machine; the script prints the file's
// path once it holds a picture. `stamp`: the file's name without .png (shotName).
export const SHOTS = ".local/share/herdr-vscode/device-shots";
export const shotName = (serial, date) => `${serial.replace(/[^A-Za-z0-9._-]/g, "_")}-${date.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "")}`;
export function screenshotCommand(device, stamp) {
  const take = device.platform === "ios" ? 'xcrun simctl io "$1" screenshot "$f.tmp.png" >/dev/null 2>&1 && mv -f "$f.tmp.png" "$f.tmp"'
    : 'adb -s "$1" exec-out screencap -p > "$f.tmp"';
  return sh(`d="$HOME/${SHOTS}"; mkdir -p "$d" || exit 1
f="$d/$2.png"
${take} && [ -s "$f.tmp" ] && mv -f "$f.tmp" "$f" && printf '%s\\n' "$f"
s=$?; rm -f "$f.tmp"; exit $s`, device.serial, stamp);
}

// Opens a URL (a deep link) in the device: Android's VIEW intent (adb shell joins its arguments into one line for the
// device's shell, so the URL goes there single-quoted), the simulator's openurl.
export function linkCommand(device, url) {
  if (device.platform === "ios") return sh('exec xcrun simctl openurl "$1" "$2"', device.serial, url);
  return sh(`q=$(printf '%s' "$2" | sed "s/'/'\\\\\\\\''/g")
exec adb -s "$1" shell "am start -W -a android.intent.action.VIEW -d '$q'"`, device.serial, url);
}

// The log in a terminal tab of a space on the device's machine: logcat, or the simulator's unified log.
export function logArgv(device) {
  if (device.platform === "ios") return ["sh", "-c", `${TOOLS_PATH}\nexec xcrun simctl spawn "$1" log stream --style compact`, "herdr-vscode", device.serial];
  return ["sh", "-c", `${TOOLS_PATH}\nexec adb -s "$1" logcat -v color`, "herdr-vscode", device.serial];
}

// The iOS Simulator app showing this simulator (this computer only).
export const simulatorCommand = (udid) => ["open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", udid]];

// Android touch input: tap and swipe, coordinates passed as positional args.
export const tapCommand = (serial, x, y) => sh('exec adb -s "$1" shell input tap "$2" "$3"', serial, String(Math.round(x)), String(Math.round(y)));
export const swipeCommand = (serial, x1, y1, x2, y2, durationMs = 150) => sh(
  'exec adb -s "$1" shell input swipe "$2" "$3" "$4" "$5" "$6"',
  serial,
  String(Math.round(x1)),
  String(Math.round(y1)),
  String(Math.round(x2)),
  String(Math.round(y2)),
  String(Math.round(durationMs)),
);

// Whether this computer has scrcpy, through the same PATH as the mirrors'.
export const SCRCPY_CHECK = sh("command -v scrcpy >/dev/null 2>&1");

// Local streaming dependencies: ffmpeg, scrcpy CLI, and scrcpy-server jar.
export const DEPS_CHECK = sh(`if command -v ffmpeg >/dev/null 2>&1; then echo ffmpeg=1; else echo ffmpeg=0; fi
if command -v scrcpy >/dev/null 2>&1; then echo scrcpy=1; else echo scrcpy=0; fi
s=""
for p in "\${SCRCPY_SERVER_PATH:-}" /opt/homebrew/share/scrcpy/scrcpy-server /usr/local/share/scrcpy/scrcpy-server; do
  [ -n "$p" ] && [ -f "$p" ] && s="$p" && break
done
if [ -z "$s" ] && command -v scrcpy >/dev/null 2>&1; then
  b=$(command -v scrcpy)
  c="$(dirname "$b")/../share/scrcpy/scrcpy-server"
  [ -f "$c" ] && s="$c"
fi
if [ -n "$s" ]; then echo server=1; else echo server=0; fi`);

export function parseDepsCheck(stdout) {
  const text = String(stdout ?? "");
  const flag = (k) => {
    const m = new RegExp(`^${k}=([01])\\s*$`, "m").exec(text);
    return m ? m[1] === "1" : null;
  };
  return { ffmpeg: flag("ffmpeg"), scrcpy: flag("scrcpy"), scrcpyServer: flag("server") };
}

// macOS's Reduce Motion (System Settings › Accessibility › Display): "1" when on.
export const REDUCE_MOTION = ["defaults", ["read", "com.apple.universalaccess", "reduceMotion"]];
