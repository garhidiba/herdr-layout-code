// What the Devices column lists: per machine, the Android devices adb sees and the booted iOS simulators, read by one
// `sh -c SCAN` on that machine (this computer, or another through hc exec), which also takes the requests herdr-device
// left there (requests.js). Pure rules, no Herdr imports, so node tests load them.

// Where adb hides when Herdr's PATH (a GUI app's) leaves it out: Android Studio's SDK on macOS and Linux, $ANDROID_HOME
// / $ANDROID_SDK_ROOT, Homebrew.
export const TOOLS_PATH = 'ADB_MDNS="${ADB_MDNS:-0}"; export ADB_MDNS\n'
  + 'PATH="$PATH:$HOME/Library/Android/sdk/platform-tools:$HOME/Android/Sdk/platform-tools'
  + '${ANDROID_HOME:+:$ANDROID_HOME/platform-tools:$ANDROID_HOME/sdk/platform-tools:$ANDROID_HOME/Sdk/platform-tools}'
  + '${ANDROID_SDK_ROOT:+:$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/sdk/platform-tools:$ANDROID_SDK_ROOT/Sdk/platform-tools}'
  + ':/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"; export PATH\n'
  + 'if ! command -v adb >/dev/null 2>&1; then\n'
  + '  for _rc in "$HOME/.zshenv" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile" "$HOME/.bashrc" "$HOME/.profile"; do\n'
  + '    [ -r "$_rc" ] || continue\n'
  + '    while IFS= read -r _line || [ -n "$_line" ]; do\n'
  + '      _line=${_line#"${_line%%[![:space:]]*}"}\n'
  + '      case "$_line" in ""|\\#*) continue ;; esac\n'
  + '      case "$_line" in\n'
  + '        export[[:space:]]ANDROID_HOME=*|ANDROID_HOME=*|export[[:space:]]ANDROID_SDK_ROOT=*|ANDROID_SDK_ROOT=*)\n'
  + '          _val=${_line#*=}\n'
  + '          _val=${_val%%#*}\n'
  + '          _val=${_val#"${_val%%[![:space:]]*}"}\n'
  + '          _val=${_val%"${_val##*[![:space:]]}"}\n'
  + '          case "$_val" in\n'
  + '            \\"*\\") _val=${_val#\\"}; _val=${_val%\\"} ;;\n'
  + '            \\\'*\\\') _val=${_val#\\\'}; _val=${_val%\\\'} ;;\n'
  + '          esac\n'
  + '          case "$_val" in\n'
  + '            "~/"*) _val="$HOME/${_val#\\~/}" ;;\n'
  + '            "\\$HOME/"*) _val="$HOME/${_val#\\$HOME/}" ;;\n'
  + '          esac\n'
  + '          [ -n "$_val" ] || continue\n'
  + '          for _sub in platform-tools sdk/platform-tools Sdk/platform-tools; do\n'
  + '            if [ -x "$_val/$_sub/adb" ]; then PATH="$PATH:$_val/$_sub"; export PATH; break 3; fi\n'
  + '          done\n'
  + '          ;;\n'
  + '      esac\n'
  + '    done < "$_rc"\n'
  + '  done\n'
  + '  if ! command -v adb >/dev/null 2>&1 && [ "$(uname -s)" = Darwin ]; then\n'
  + '    for _d in /Volumes/*/Android/sdk/platform-tools /Volumes/*/Android/Sdk/platform-tools; do\n'
  + '      [ -x "$_d/adb" ] && PATH="$PATH:$_d" && export PATH && break\n'
  + '    done\n'
  + '  fi\n'
  + 'fi';

// The folder herdr-device writes requests into, under the machine's $HOME (bin/herdr-device).
export const REQUESTS = ".local/share/herdr-vscode/device-requests";

// One pass on one machine. Sections: `@@adb` then `adb devices -l` (or `@@missing`), `@@ios` then simctl's JSON (macOS
// only), `@@req` then each request file's first line (each file renamed first, so a second reader never gets it twice,
// then removed), `@@end`. `adb devices` starts adb's server when none runs, as any adb command does.
export const SCAN = `${TOOLS_PATH}
echo @@adb
if command -v adb >/dev/null 2>&1; then adb devices -l 2>/dev/null; else echo @@missing; fi
echo @@ios
if [ "$(uname -s)" = Darwin ] && command -v xcrun >/dev/null 2>&1; then xcrun simctl list devices booted -j 2>/dev/null; fi
echo @@req
d="$HOME/${REQUESTS}"
for f in "$d"/*.req; do
  [ -f "$f" ] || continue
  t="$f.$$.taken"
  mv -f "$f" "$t" 2>/dev/null || continue
  head -n 1 "$t" | cut -c1-300
  rm -f "$t"
done
echo @@end`;

// `adb devices -l`: "List of devices attached", then `<serial> <state> key:value…` rows (state: device, offline,
// unauthorized, authorizing, no permissions (…), recovery, sideload, bootloader…). Daemon chatter starts with "*".
export function parseAdb(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("List of devices") || line.startsWith("*") || line.startsWith("adb ")) continue;
    const m = /^(\S+)\s+(no permissions(?: \([^)]*\))?|\S+)(.*)$/.exec(line);
    if (!m) continue;
    const props = Object.fromEntries([...m[3].matchAll(/(\w+):(\S+)/g)].map(p => [p[1], p[2]]));
    const model = props.model?.replace(/_/g, " ") ?? null;
    out.push({
      platform: "android", serial: m[1], state: m[2].startsWith("no permissions") ? "no permissions" : m[2],
      model, product: props.product ?? null,
      emulator: m[1].startsWith("emulator-") || /^sdk_|_sdk_|emulator/i.test(props.product ?? ""),
    });
  }
  return out;
}

// `xcrun simctl list devices booted -j`: { devices: { <runtime id>: [{ udid, name, state }] } }; the runtime id's tail
// (com.apple.CoreSimulator.SimRuntime.iOS-17-5) reads as "iOS 17.5".
export function parseSimctl(text) {
  let json;
  try { json = JSON.parse(text); } catch { return []; }
  const out = [];
  for (const [runtime, list] of Object.entries(json?.devices ?? {})) {
    const m = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)$/.exec(runtime);
    const os = m ? `${m[1]} ${m[2].replace(/-/g, ".")}` : runtime;
    for (const d of Array.isArray(list) ? list : []) {
      if (d?.state !== "Booted" || typeof d.udid !== "string") continue;
      out.push({ platform: "ios", serial: d.udid, state: "booted", model: d.name ?? "Simulator", runtime: os, emulator: true });
    }
  }
  return out;
}

// SCAN's output → { adb: "ok" | "missing", devices, requests: [line] }, or null when it didn't run to its end.
export function parseScan(stdout) {
  const text = String(stdout ?? "");
  if (!/^@@end\s*$/m.test(text)) return null;
  const part = (name, next) => {
    const m = new RegExp(`^@@${name}\\r?\\n([\\s\\S]*?)^@@${next}\\s*$`, "m").exec(text);
    return m ? m[1] : "";
  };
  const adb = part("adb", "ios"), ios = part("ios", "req");
  return {
    adb: /^@@missing\s*$/m.test(adb) ? "missing" : "ok",
    devices: [...parseAdb(adb), ...parseSimctl(ios)],
    requests: part("req", "end").split(/\r?\n/).map(l => l.trim()).filter(Boolean),
  };
}

// A device that can be shown and driven: adb's `device`, a booted simulator.
export const isReady = (d) => d.state === "device" || d.state === "booted";

// One device across machines: its machine ("" for this computer) and serial.
export const deviceKey = (machine, serial) => `${machine ?? ""}\u0000${serial}`;
export const keyParts = (key) => { const i = key.indexOf("\u0000"); return { machine: key.slice(0, i) || null, serial: key.slice(i + 1) }; };

// The ready devices of `scans` ({ [machine ?? ""]: { devices } }) that `before` (a Set of keys, null on the first pass)
// didn't have. The first pass only takes stock: devices already there when Herdr starts open nothing.
export function arrivals(before, scans) {
  const now = new Set();
  for (const [machine, scan] of Object.entries(scans)) for (const d of scan?.devices ?? []) if (isReady(d)) now.add(deviceKey(machine, d.serial));
  return { now, fresh: before ? [...now].filter(k => !before.has(k)) : [] };
}

// The name a row shows: the model (adb's has underscores) or the serial; and its kind.
export const deviceName = (d) => d.model || d.serial;
export function deviceKind(d) {
  if (d.platform === "ios") return `Simulator · ${d.runtime}`;
  return d.emulator ? "Emulator" : /:\d+$/.test(d.serial) ? "Device · Wi-Fi" : "Device · USB";
}
// adb states a person can act on, said plainly.
const NOTES = { unauthorized: "Allow USB debugging on the device", offline: "Offline", authorizing: "Authorizing…",
  "no permissions": "No permission (udev rules)", recovery: "Recovery", sideload: "Sideload", bootloader: "Bootloader" };
export const stateNote = (d) => isReady(d) ? null : NOTES[d.state] ?? d.state;
