// node --test mods/vscode-device/test/view.test.mjs — the Devices column drawn with stand-ins for gpui and Herdr
// (stub/): its rows, Mirror ↔ Starting… ↔ Stop, the disabled reasons, a row's actions, the screenshot into the Image
// Viewer, the sash beside the side panel.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register("./stub/loader.mjs", import.meta.url);
const { world } = await import("./stub/herdr.mjs");
const { texts, byId, call, fakeCx } = await import("./stub/ui.mjs");
const { default: Devices } = await import("../main.js");
const { STATE, MIRRORS, FOCUS } = await import("../watch.js");
const { deviceKey } = await import("../devices.js");
const { frameDirKey } = await import("../frames.js");

const shipped = JSON.parse(readFileSync(new URL("../../../layouts/vscode.json", import.meta.url), "utf8"));
const emu = { platform: "android", serial: "emulator-5554", state: "device", model: "Pixel 8", emulator: true };
const usb = { platform: "android", serial: "R5CT", state: "unauthorized", model: null, emulator: false };
const sim = { platform: "ios", serial: "SIM-1", state: "booted", model: "iPhone 15", runtime: "iOS 17.5", emulator: true };
function setup({ devices = [emu, usb, sim], machines = [], scrcpy = true, deps = null, active = null } = {}) {
  Object.assign(world, { shared: new Map(), files: new Map(), execs: [], runs: [], notes: [], hcs: [], overlays: [], props: {}, layout: structuredClone(shipped), window: { visible: true } });
  world.spaces = [{ id: "s1", active: true, machine: active }, ...machines.map((m, i) => ({ id: `r${i}`, active: false, machine: m.name }))];
  const resolvedDeps = deps ?? (typeof scrcpy === "boolean" ? { ffmpeg: true, scrcpy, scrcpyServer: scrcpy } : null);
  world.shared.set(STATE, { active, scrcpy, deps: resolvedDeps, machines: [
    { name: null, kind: "local", state: "connected", adb: "ok", devices, error: null },
    ...machines.map(m => ({ kind: "ssh", state: "connected", adb: "ok", error: null, target: `root@${m.name}`, ...m })),
  ] });
  const view = new Devices();
  view.init({}, fakeCx());
  return view;
}
const draw = (view) => view.render(fakeCx());
const click = async (tree, id) => { const cx = fakeCx(); call(tree, id, "on_click")?.({}, cx); await cx.idle(); };

test("each device in a row: name, kind and serial; a note where adb can't use it; ready ones first", () => {
  const out = texts(draw(setup()));
  assert.ok(out.includes("Devices"));
  assert.ok(out.includes("2"), "two ready devices in the badge");
  assert.ok(out.includes("Pixel 8") && out.includes("Emulator · emulator-5554"));
  assert.ok(out.includes("R5CT") && out.includes("Allow USB debugging on the device"));
  assert.ok(out.includes("iPhone 15") && out.includes("Simulator · iOS 17.5 · SIM-1"));
  assert.ok(out.indexOf("Pixel 8") < out.indexOf("R5CT") && out.indexOf("iPhone 15") < out.indexOf("R5CT"));
});

test("Mirror asks for a mirror; the same button reads Starting… then Stop, and Stop ends it", async () => {
  const view = setup(), key = deviceKey(null, "emulator-5554");
  await click(draw(view), `mirror-${key}`);
  assert.deepEqual(world.shared.get(MIRRORS).map(m => [m.machine, m.serial, m.started]), [[null, "emulator-5554", 0]]);
  let tree = draw(view);
  assert.deepEqual(texts(byId(tree, `mirror-${key}`)), ["Starting…"]);
  world.shared.set(MIRRORS, [{ ...world.shared.get(MIRRORS)[0], started: 1 }]);
  tree = draw(view);
  assert.deepEqual(texts(byId(tree, `mirror-${key}`)), ["Stop"]);
  await click(tree, `mirror-${key}`);
  assert.deepEqual(world.shared.get(MIRRORS), []);
  assert.equal(world.hcs.at(-1)[0], "kill");
});

test("no Mirror without scrcpy or ffmpeg, or for a device behind a --via machine; it says why", () => {
  let tree = draw(setup({ scrcpy: false }));
  assert.match(call(tree, `mirror-${deviceKey(null, "emulator-5554")}`, "tooltip"), /scrcpy/);
  assert.equal(call(tree, `mirror-${deviceKey(null, "emulator-5554")}`, "on_click"), null);
  tree = draw(setup({ deps: { ffmpeg: false, scrcpy: true, scrcpyServer: true } }));
  assert.match(call(tree, `mirror-${deviceKey(null, "emulator-5554")}`, "tooltip"), /ffmpeg/);
  assert.equal(call(tree, `mirror-${deviceKey(null, "emulator-5554")}`, "on_click"), null);
  const view = setup({ devices: [], machines: [{ name: "fly", kind: "via", devices: [emu] }], active: "fly" });
  tree = draw(view);
  assert.match(call(tree, `mirror-${deviceKey("fly", "emulator-5554")}`, "tooltip"), /through a command/);
  assert.ok(texts(tree).includes("No mirror (reached through a command)"));
});

test("the active machine alone, or all machines", async () => {
  const view = setup({ machines: [{ name: "orangepi", devices: [{ ...emu, serial: "X1", model: "Remote" }] }] });
  let tree = draw(view);
  assert.ok(!texts(tree).includes("Remote"));
  await click(tree, "scope-all");
  tree = draw(view);
  assert.ok(texts(tree).includes("ORANGEPI") && texts(tree).includes("Remote"));
});

test("a click opens a row's actions in place; a request's focus opens that row", async () => {
  const view = setup(), key = deviceKey(null, "emulator-5554");
  let tree = draw(view);
  assert.equal(call(tree, `actions-${key}`, "h"), 0);
  await click(tree, `head-${key}`);
  tree = draw(view);
  assert.equal(call(tree, `actions-${key}`, "h"), 78);
  assert.ok(["Home", "Back", "Recents", "Rotate", "Screenshot", "Logcat", "Open"].every(l => texts(byId(tree, `actions-${key}`)).includes(l)));
  world.shared.set(FOCUS, { key: deviceKey(null, "SIM-1"), at: 99 });
  tree = draw(view);
  assert.equal(call(tree, `actions-${deviceKey(null, "SIM-1")}`, "h"), 78);
  assert.equal(call(tree, `actions-${key}`, "h"), 0);
  assert.ok(!texts(byId(tree, `actions-${deviceKey(null, "SIM-1")}`)).includes("Home"), "a simulator has no Android keys");
});

test("Home runs adb on the device's machine; Screenshot shows the saved file in the Image Viewer", async () => {
  const view = setup({ devices: [], machines: [{ name: "orangepi", devices: [emu] }], active: "orangepi" }), key = deviceKey("orangepi", "emulator-5554");
  view.open = key;
  let tree = draw(view);
  await click(tree, `home-${key}`);
  const [cmd, args, opt] = world.execs.at(-1);
  assert.equal(cmd, "sh");
  assert.deepEqual(args.slice(-2), ["emulator-5554", "KEYCODE_HOME"]);
  assert.equal(opt.on, "orangepi");
  world.exec = async () => ({ code: 0, stdout: "/home/me/.local/share/herdr-vscode/device-shots/emulator-5554-1.png\n", stderr: "" });
  await click(draw(view), `shot-${key}`);
  assert.deepEqual(world.shared.get("vscode-viewer.image-open").file, "/home/me/.local/share/herdr-vscode/device-shots/emulator-5554-1.png");
  assert.equal(world.shared.get("vscode-viewer.image-open").on, "orangepi");
  assert.deepEqual(world.runs.at(-1), ["layout.show", { id: "image-panel" }]);
  world.exec = async () => ({ code: 1, stdout: "", stderr: "error: device offline" });
  await click(draw(view), `back-${key}`);
  assert.match(world.notes.at(-1).body, /device offline/);
  world.exec = async () => ({ code: 0, stdout: "", stderr: "" });
});

test("Logcat opens a tab in a space on the device's machine", async () => {
  const view = setup(), key = deviceKey(null, "emulator-5554");
  view.open = key;
  await click(draw(view), `log-${key}`);
  const [name, args] = world.runs.at(-1);
  assert.equal(name, "tab.new");
  assert.equal(args.space, "s1");
  assert.equal(args.argv.at(-1), "emulator-5554");
});

test("the sash to the side panel shows while a card is left of the column, and resizes this column", async () => {
  const view = setup();
  let tree = draw(view);
  const press = call(tree, "device-sash", "on_mouse_down");
  press({ position: { x: 900 } }, fakeCx());
  assert.deepEqual(world.overlays.at(-1).props, { sideResize: { x: 900, column: "device-panel" } });
  const findIn = (n, id) => n?.id === id ? n : (n?.children ?? []).map(c => findIn(c, id)).find(Boolean);
  for (const id of ["panel", "image-panel"]) findIn(world.layout, id).hidden = true;
  tree = draw(view);
  assert.equal(byId(tree, "device-sash"), null);
});

test("nothing yet, then nothing found: it says what to do", () => {
  const view = setup({ devices: [] });
  world.shared.delete(STATE);
  assert.ok(texts(draw(view)).includes("Looking for devices…"));
  world.shared.set(STATE, { active: null, scrcpy: true, deps: { ffmpeg: true, scrcpy: true, scrcpyServer: true }, machines: [{ name: null, kind: "local", state: "connected", adb: "ok", devices: [], error: null }] });
  assert.ok(texts(draw(view)).some(s => /Start an emulator/.test(s)));
});

test("Embedded Screen Stage renders polled JPEG frames, handles tap/swipe/scroll, Pop out, and Stop", async () => {
  const view = setup();
  const key = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  await click(draw(view), `mirror-${key}`);

  // Before the first frame lands, the stage shows Starting screen…
  let tree = draw(view);
  assert.ok(byId(tree, "device-stage"), "stage renders above the device list");
  assert.ok(texts(byId(tree, "device-stage")).some(s => /Starting/.test(s)));

  // Feed a meta.json frame and poll once
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }));
  const pollCx = fakeCx();
  await view.pollFrame(view.activeMirror(), pollCx);
  assert.equal(pollCx.notified, 1);

  tree = draw(view);
  const imgNode = byId(tree, "stage-image");
  assert.ok(imgNode);
  assert.equal(imgNode.calls.find(([k]) => k === "image")?.[1], `mods/vscode-device/.frames/${dirKey}/f-000001.jpg`);

  // Tap (< 10px local travel) -> adb shell input tap
  const bounds = { x: 0, y: 0, width: 180, height: 400 };
  const tapCx = fakeCx();
  call(tree, "stage-screen", "on_mouse_down")({ local_position: { x: 90, y: 200 }, bounds }, tapCx);
  call(tree, "stage-screen", "on_mouse_up")({ local_position: { x: 92, y: 202 }, bounds }, tapCx);
  await tapCx.idle();
  assert.deepEqual(world.execs.at(-1)[1].slice(-3), ["emulator-5554", "552", "1212"]);
  assert.match(world.execs.at(-1)[1][1], /input tap/);

  // Swipe (>= 10px local travel) -> adb shell input swipe
  const swipeCx = fakeCx();
  call(tree, "stage-screen", "on_mouse_down")({ local_position: { x: 90, y: 300 }, bounds }, swipeCx);
  call(tree, "stage-screen", "on_mouse_up")({ local_position: { x: 90, y: 100 }, bounds }, swipeCx);
  await swipeCx.idle();
  assert.match(world.execs.at(-1)[1][1], /input swipe/);
  assert.deepEqual(world.execs.at(-1)[1].slice(-6, -1), ["emulator-5554", "540", "1800", "540", "600"]);

  // Scroll wheel -> short vertical swipe
  const scrollCx = fakeCx();
  call(tree, "stage-screen", "on_scroll_wheel")({ delta: { x: 0, y: -40 }, local_position: { x: 90, y: 200 }, bounds }, scrollCx);
  await scrollCx.idle();
  assert.match(world.execs.at(-1)[1][1], /input swipe/);

  // Compact control bar has Home, Back, Recents, Rotate, Screenshot, Logcat, Open
  const ctrlTexts = texts(byId(tree, "stage-controls"));
  for (const label of ["Home", "Back", "Recents", "Rotate", "Screenshot", "Logcat", "Open"]) {
    assert.ok(ctrlTexts.includes(label), `stage controls include ${label}`);
  }

  // Pop out launches external scrcpy via hc
  await click(tree, "stage-popout");
  assert.equal(world.hcs.at(-1)[0], "run");
  assert.ok(world.hcs.at(-1).some(a => typeof a === "string" && a.includes("scrcpy")));

  // Stop ends the mirror and hides the stage
  await click(tree, "stage-stop");
  assert.deepEqual(world.shared.get(MIRRORS), []);
  assert.equal(byId(draw(view), "device-stage"), null);
});

test("local iOS Simulator uses embedded Mirror button and Pop out opens Simulator app", async () => {
  const view = setup();
  const key = deviceKey(null, "SIM-1");
  await click(draw(view), `mirror-${key}`);
  assert.deepEqual(world.shared.get(MIRRORS).map(m => [m.serial, m.platform]), [["SIM-1", "ios"]]);
  const tree = draw(view);
  assert.ok(byId(tree, "device-stage"));
  await click(tree, "stage-popout");
  assert.deepEqual(world.execs.at(-1).slice(0, 2), ["open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", "SIM-1"]]);
});
