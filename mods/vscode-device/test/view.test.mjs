// node --test mods/vscode-device/test/view.test.mjs — the Devices column drawn with stand-ins for gpui and Herdr
// (stub/): its rows, Mirror ↔ Starting… ↔ Stop, the disabled reasons, a row's actions, the screenshot into the Image
// Viewer, the sash beside the side panel.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";

register("./stub/loader.mjs", import.meta.url);
const { world } = await import("./stub/herdr.mjs");
const { texts, byId, call, fakeCx } = await import("./stub/ui.mjs");
const { default: Devices } = await import("../main.js");
const { STATE, MIRRORS, FOCUS, KICK } = await import("../watch.js");
const { deviceKey } = await import("../devices.js");
const { frameDirKey } = await import("../frames.js");

const shipped = JSON.parse(readFileSync(new URL("../../../layouts/vscode.json", import.meta.url), "utf8"));
const emu = { platform: "android", serial: "emulator-5554", state: "device", model: "Pixel 8", emulator: true };
const usb = { platform: "android", serial: "R5CT", state: "unauthorized", model: null, emulator: false };
const sim = { platform: "ios", serial: "SIM-1", state: "booted", model: "iPhone 15", runtime: "iOS 17.5", emulator: true };
function setup({ devices = [emu, usb, sim], machines = [], scrcpy = true, deps = null, active = null, props = {} } = {}) {
  Object.assign(world, { shared: new Map(), files: new Map(), execs: [], runs: [], notes: [], hcs: [], overlays: [], props, layout: structuredClone(shipped), window: { visible: true } });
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

test("Mirror asks for a mirror; the staged row reads Starting… then Viewing, and stage Stop ends it", async () => {
  const view = setup(), key = deviceKey(null, "emulator-5554");
  await click(draw(view), `mirror-${key}`);
  assert.deepEqual(world.shared.get(MIRRORS).map(m => [m.machine, m.serial, m.started]), [[null, "emulator-5554", 0]]);
  let tree = draw(view);
  assert.deepEqual(texts(byId(tree, `mirror-${key}`)), ["Starting…"]);
  world.shared.set(MIRRORS, [{ ...world.shared.get(MIRRORS)[0], started: 1 }]);
  tree = draw(view);
  assert.deepEqual(texts(byId(tree, `mirror-${key}`)), ["Viewing"]);
  await click(tree, "stage-stop");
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
  call(tree, "stage-hit", "on_mouse_down")({ local_position: { x: 90, y: 200 }, bounds }, tapCx);
  call(tree, "stage-hit", "on_mouse_up")({ local_position: { x: 92, y: 202 }, bounds }, tapCx);
  await tapCx.idle();
  assert.deepEqual(world.execs.at(-1)[1].slice(-3), ["emulator-5554", "552", "1212"]);
  assert.match(world.execs.at(-1)[1][1], /input tap/);

  // Swipe (>= 10px local travel) -> adb shell input swipe
  const swipeCx = fakeCx();
  call(tree, "stage-hit", "on_mouse_down")({ local_position: { x: 90, y: 300 }, bounds }, swipeCx);
  call(tree, "stage-hit", "on_mouse_up")({ local_position: { x: 90, y: 100 }, bounds }, swipeCx);
  await swipeCx.idle();
  assert.match(world.execs.at(-1)[1][1], /input swipe/);
  assert.deepEqual(world.execs.at(-1)[1].slice(-6, -1), ["emulator-5554", "540", "1800", "540", "600"]);

  // Scroll wheel -> short vertical swipe
  const scrollCx = fakeCx();
  call(tree, "stage-hit", "on_scroll_wheel")({ delta: { x: 0, y: -40 }, local_position: { x: 90, y: 200 }, bounds }, scrollCx);
  await scrollCx.idle();
  assert.match(world.execs.at(-1)[1][1], /input swipe/);

  // Bottom stage controls keep a single row: Logcat + Deep link + Open (no duplicate text buttons)
  const ctrlTexts = texts(byId(tree, "stage-controls"));
  assert.ok(ctrlTexts.includes("Logcat") && ctrlTexts.includes("Open"));
  for (const dup of ["Home", "Back", "Recents", "Rotate", "Screenshot"]) {
    assert.ok(!ctrlTexts.includes(dup), `stage controls omit duplicate ${dup}`);
  }
  assert.ok(byId(tree, "stage-rail"), "vertical emulator icon rail renders beside stage-screen");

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

test("remote iOS Simulator enables Mirror button and Pop out targets mirror.machine", async () => {
  const remoteSim = { platform: "ios", serial: "SIM-REM-1", state: "booted", model: "iPhone 16", runtime: "iOS 18.0", emulator: true };
  const view = setup({ devices: [], machines: [{ name: "macstudio", devices: [remoteSim] }], active: "macstudio" });
  const key = deviceKey("macstudio", "SIM-REM-1");
  let tree = draw(view);
  assert.ok(call(tree, `mirror-${key}`, "on_click"), "remote iOS Mirror button is clickable");
  await click(tree, `mirror-${key}`);
  assert.deepEqual(world.shared.get(MIRRORS).map(m => [m.machine, m.serial, m.platform, m.deviceName]), [["macstudio", "SIM-REM-1", "ios", "iPhone 16"]]);
  tree = draw(view);
  await click(tree, "stage-popout");
  const [cmd, args, opt] = world.execs.at(-1);
  assert.equal(cmd, "open");
  assert.deepEqual(args, ["-a", "Simulator", "--args", "-CurrentDeviceUDID", "SIM-REM-1"]);
  assert.equal(opt.on, "macstudio");
});

test("tab mode: no sash, no outer card border, 2-column wide layout with tall stage, and polls even when device-panel is hidden", async () => {
  const findIn = (n, id) => n?.id === id ? n : (n?.children ?? []).map(c => findIn(c, id)).find(Boolean);
  const view = setup({ props: { tab: true } });
  const key = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  await click(draw(view), `mirror-${key}`);

  // Feed a frame and trigger on_size_change with wide tab dimensions (900 x 800)
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }));
  await view.pollFrame(view.activeMirror(), fakeCx());

  let tree = draw(view);
  call(tree, "device-column", "on_size_change")({ width: 900, height: 800 }, fakeCx());
  tree = draw(view);

  // No sash and no outer card border/rounding in tab mode
  assert.equal(byId(tree, "device-sash"), null);
  assert.equal(byId(tree, "devices-open-tab"), null);
  assert.equal(byId(tree, "stage-open-tab"), null);
  const card = byId(tree, "devices");
  assert.equal(card.calls.some(([k]) => k === "rounded"), false);
  assert.equal(card.calls.some(([k]) => k === "border_1"), false);

  // Wide 2-column layout: devices-body contains stage + 260px devices-list
  assert.ok(byId(tree, "devices-body"), "wide tab renders 2-column body");
  assert.equal(call(tree, "devices-list", "w"), 260);
  // Available height = Math.max(260, 800 - 150) = 650 (taller than 420px fixed cap)
  assert.equal(call(tree, "stage-screen", "h"), 650);

  // Polling stays active in tab mode even when device-panel column is hidden
  findIn(world.layout, "device-panel").hidden = true;
  assert.equal(view.shouldPoll(), true);
  world.window.visible = false;
  assert.equal(view.shouldPoll(), false);

  // Panel mode does NOT poll when device-panel is hidden
  const panelView = setup();
  await click(draw(panelView), `mirror-${key}`);
  findIn(world.layout, "device-panel").hidden = true;
  assert.equal(panelView.shouldPoll(), false);
});

test("Open in Tab runs tab.new with stageKey and hides device-panel", async () => {
  const view = setup(), key = deviceKey(null, "emulator-5554");
  await click(draw(view), `mirror-${key}`);
  const tree = draw(view);
  assert.ok(byId(tree, "devices-open-tab"));
  assert.equal(byId(tree, "stage-open-tab"), null);

  await click(tree, "devices-open-tab");
  assert.deepEqual(world.runs.slice(-2), [
    ["tab.new", { name: "Devices", mod: "vscode-device", props: { tab: true, stageKey: key } }],
    ["layout.hide", { id: "device-panel" }],
  ]);
});

test("staged device row never renders duplicate controls; non-staged mirror row switches stage on click", async () => {
  const view = setup();
  const emuKey = deviceKey(null, "emulator-5554");
  const simKey = deviceKey(null, "SIM-1");

  // Expand emulator row before mirroring, then start mirroring it
  await click(draw(view), `head-${emuKey}`);
  assert.equal(call(draw(view), `actions-${emuKey}`, "h"), 78);
  await click(draw(view), `mirror-${emuKey}`);
  world.shared.set(MIRRORS, [{ ...world.shared.get(MIRRORS)[0], started: 1 }]);

  // Even after clicking its row or receiving FOCUS, staged row stays collapsed with no duplicate buttons
  let tree = draw(view);
  assert.equal(call(tree, `actions-${emuKey}`, "h"), 0);
  assert.deepEqual(texts(byId(tree, `actions-${emuKey}`)), []);
  assert.deepEqual(texts(byId(tree, `mirror-${emuKey}`)), ["Viewing"]);
  await click(tree, `head-${emuKey}`);
  world.shared.set(FOCUS, { key: emuKey, at: 123 });
  tree = draw(view);
  assert.equal(call(tree, `actions-${emuKey}`, "h"), 0);
  assert.deepEqual(texts(byId(tree, `actions-${emuKey}`)), []);

  // Non-staged ready device can still expand normally
  await click(tree, `head-${simKey}`);
  tree = draw(view);
  assert.equal(call(tree, `actions-${simKey}`, "h"), 78);

  // Start second mirror -> sim becomes staged, emu becomes background mirror with View badge
  await click(tree, `mirror-${simKey}`);
  world.shared.set(MIRRORS, world.shared.get(MIRRORS).map(m => ({ ...m, started: 1 })));
  tree = draw(view);
  assert.equal(call(tree, `actions-${simKey}`, "h"), 0);
  assert.deepEqual(texts(byId(tree, `mirror-${simKey}`)), ["Viewing"]);
  assert.deepEqual(texts(byId(tree, `mirror-${emuKey}`)), ["View"]);

  // Clicking the background mirrored row switches the stage back to emulator
  await click(tree, `head-${emuKey}`);
  tree = draw(view);
  assert.deepEqual(texts(byId(tree, `mirror-${emuKey}`)), ["Viewing"]);
  assert.deepEqual(texts(byId(tree, `mirror-${simKey}`)), ["View"]);
});

test("monotonic layered stage keeps rendered trail underneath current frame and promotes stableFrame after warmMs", async () => {
  const view = setup();
  const key = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;
  await click(draw(view), `mirror-${key}`);

  const stageImages = (tree) =>
    byId(tree, "stage-screen").kids
      .filter((k) => k?.calls?.some(([c]) => c === "image"))
      .map((k) => [
        k.calls.find(([c]) => c === "id")?.[1],
        k.calls.find(([c]) => c === "image")?.[1],
      ]);

  const realNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  try {
    // Frame 1: only stage-image renders; render() marks f-000001.jpg as warming and rendered
    world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    let tree = draw(view);
    assert.deepEqual(stageImages(tree), [
      ["stage-image", `mods/vscode-device/.frames/${dirKey}/f-000001.jpg`],
    ]);
    assert.ok(byId(tree, "stage-screen").calls.some(([k]) => k === "relative"));

    // Continuous 60fps frames 2..6 (each rendered): monotonic trail stays immediately underneath current frame
    for (let seq = 2; seq <= 6; seq++) {
      now += 16;
      world.files.set(metaPath, JSON.stringify({ frame: `f-00000${seq}.jpg`, deviceWidth: 1080, deviceHeight: 2400, at: now }));
      await view.pollFrame(view.activeMirror(), fakeCx());
      tree = draw(view);
    }
    assert.deepEqual(stageImages(tree), [
      ["stage-image-layer-0", `mods/vscode-device/.frames/${dirKey}/f-000001.jpg`],
      ["stage-image-layer-1", `mods/vscode-device/.frames/${dirKey}/f-000003.jpg`],
      ["stage-image-layer-2", `mods/vscode-device/.frames/${dirKey}/f-000004.jpg`],
      ["stage-image-layer-3", `mods/vscode-device/.frames/${dirKey}/f-000005.jpg`],
      ["stage-image", `mods/vscode-device/.frames/${dirKey}/f-000006.jpg`],
    ]);
    for (const [id] of stageImages(tree)) {
      assert.ok(byId(tree, id).calls.some(([k]) => k === "absolute"));
    }

    // Render runs again after warmMs >= 120ms -> marks f-000001.jpg warmReady; Frame 7 promotes it to stableFrame
    now += 120;
    draw(view);
    world.files.set(metaPath, JSON.stringify({ frame: "f-000007.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    tree = draw(view);
    assert.equal(view.frames.get(key)?.stableFrame, "f-000001.jpg");
    assert.deepEqual(stageImages(tree), [
      ["stage-image-layer-0", `mods/vscode-device/.frames/${dirKey}/f-000001.jpg`],
      ["stage-image-layer-1", `mods/vscode-device/.frames/${dirKey}/f-000004.jpg`],
      ["stage-image-layer-2", `mods/vscode-device/.frames/${dirKey}/f-000005.jpg`],
      ["stage-image-layer-3", `mods/vscode-device/.frames/${dirKey}/f-000006.jpg`],
      ["stage-image", `mods/vscode-device/.frames/${dirKey}/f-000007.jpg`],
    ]);
  } finally {
    Date.now = realNow;
  }
});

test("inactive window throttles frame polling to 100ms, requires render after 180ms warm window, preserves stableFrame without render, and ignores pollFrame after Stop", async () => {
  const view = setup();
  const key = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;
  await click(draw(view), `mirror-${key}`);

  world.window = { visible: true, active: true };
  assert.deepEqual(view.framePollPolicy(), { pollMs: 16, warmMs: 120 });
  world.window = { visible: true, active: false };
  assert.deepEqual(view.framePollPolicy(), { pollMs: 100, warmMs: 180 });

  const realNow = Date.now;
  let now = 20000;
  Date.now = () => now;
  try {
    // Establish stableFrame while active (render before + render after 120ms -> promote on next frame)
    world.window = { visible: true, active: true };
    world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    draw(view);

    now += 130;
    draw(view);
    world.files.set(metaPath, JSON.stringify({ frame: "f-000002.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    draw(view); // f-000001.jpg is now stableFrame, f-000002.jpg starts warming at 20130

    // Window moves behind another window (active: false): 150ms is < 180ms inactive warmMs
    world.window = { visible: true, active: false };
    now += 150;
    draw(view);
    world.files.set(metaPath, JSON.stringify({ frame: "f-000003.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    assert.equal(view.frames.get(key)?.stableFrame, "f-000001.jpg", "does not promote before 180ms when inactive");

    // Wall-clock passes >= 180ms WITHOUT render() -> still must NOT promote
    now += 40;
    world.files.set(metaPath, JSON.stringify({ frame: "f-000004.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    assert.equal(view.frames.get(key)?.stableFrame, "f-000001.jpg", "wall-clock alone does not promote without render()");

    // Once render() runs after >= 180ms, next pollFrame promotes f-000002.jpg; subsequent polls without render keep it pinned
    draw(view);
    world.files.set(metaPath, JSON.stringify({ frame: "f-000005.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now }));
    await view.pollFrame(view.activeMirror(), fakeCx());
    assert.equal(view.frames.get(key)?.stableFrame, "f-000002.jpg");

    for (let seq = 6; seq <= 12; seq++) {
      now += 100;
      world.files.set(metaPath, JSON.stringify({ frame: `f-${String(seq).padStart(6, "0")}.jpg`, deviceWidth: 1080, deviceHeight: 2400, at: now }));
      await view.pollFrame(view.activeMirror(), fakeCx());
    }
    const tree = draw(view);
    const renderedImgs = byId(tree, "stage-screen").kids
      .filter((k) => k?.calls?.some(([c]) => c === "image"))
      .map((k) => k.calls.find(([c]) => c === "image")?.[1]);
    assert.deepEqual(renderedImgs, [
      `mods/vscode-device/.frames/${dirKey}/f-000001.jpg`,
      `mods/vscode-device/.frames/${dirKey}/f-000002.jpg`,
      `mods/vscode-device/.frames/${dirKey}/f-000004.jpg`,
      `mods/vscode-device/.frames/${dirKey}/f-000012.jpg`,
    ], "unrendered frames 5..11 never enter the rendered layer stack");
    assert.equal(byId(tree, "stage-image").calls.find(([k]) => k === "image")?.[1], `mods/vscode-device/.frames/${dirKey}/f-000012.jpg`);

    // Async race: pollFrame finishing after stopOne must not resurrect frames entry
    const staleMirror = view.activeMirror();
    await click(tree, "stage-stop");
    assert.equal(view.frames.has(key), false);
    const lateCx = fakeCx();
    world.files.set(metaPath, JSON.stringify({ frame: "f-000013.jpg", deviceWidth: 1080, deviceHeight: 2400, at: now + 50 }));
    await view.pollFrame(staleMirror, lateCx);
    assert.equal(view.frames.has(key), false, "stopped mirror frame is not resurrected by late pollFrame");
    assert.equal(lateCx.notified, 0);
  } finally {
    Date.now = realNow;
  }
});

test("adaptive resolution: stage resize debounces 600ms, updates MIRRORS maxSize and KICK, and preserves frames during transition", async () => {
  const view = setup({ props: { tab: true } });
  const key = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;

  // Start mirroring at default narrow size, then simulate a prior 1920 stream to test 720 -> 1080 debounce
  await click(draw(view), `mirror-${key}`);
  assert.equal(world.shared.get(MIRRORS)[0].maxSize, 1080);
  world.shared.set(MIRRORS, [{ ...world.shared.get(MIRRORS)[0], maxSize: 1920 }]);

  // Feed a live frame so we can verify it is preserved during resolution switch
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }));
  await view.pollFrame(view.activeMirror(), fakeCx());
  assert.equal(view.frames.get(key)?.frame, "f-000001.jpg");

  // Controlled sleep cx to test 600ms debounce cancellation
  const sleepers = [];
  const makeCx = () => {
    const cx = {
      notified: 0,
      notify() { cx.notified++; },
      stop_propagation() {},
      sleep(ms) { return new Promise(resolve => sleepers.push({ ms, resolve })); },
      spawn(fn) { fn(cx); },
    };
    return cx;
  };

  // First resize to 300x480 (fit height 330 * 2 = 660 -> bucket 720)
  const cx1 = makeCx();
  call(draw(view), "device-column", "on_size_change")({ width: 300, height: 480 }, cx1);
  view.render(cx1);
  assert.equal(sleepers.length, 1);
  assert.equal(sleepers[0].ms, 600);

  // Before 600ms fires, resize again to 900x800 (fit height 650 * 2 = 1300 -> capped at 1080)
  const cx2 = makeCx();
  call(draw(view), "device-column", "on_size_change")({ width: 900, height: 800 }, cx2);
  view.render(cx2);
  assert.equal(sleepers.length, 2);
  assert.equal(sleepers[1].ms, 600);

  // Even if another render occurs at the same size (e.g. frame poll), it does not reset the timer
  view.render(cx2);
  assert.equal(sleepers.length, 2);

  // Resolve the superseded first timer -> must NOT update MIRRORS
  const kickBefore = world.shared.get(KICK);
  sleepers[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(world.shared.get(MIRRORS)[0].maxSize, 1920, "superseded resize timer does not apply");

  // Resolve the latest timer -> updates maxSize to 1080 and triggers KICK
  sleepers[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(world.shared.get(MIRRORS)[0].maxSize, 1080);
  assert.ok(world.shared.get(KICK) >= kickBefore && world.shared.get(KICK) > 0);
  assert.equal(view.frames.get(key)?.frame, "f-000001.jpg", "previous frame preserved during resolution switch");
});

test("vertical emulator icon rail: 10 Android actions, iOS filter (Screenshot & Zoom only), and 1.5x Zoom toggle", async () => {
  const view = setup();
  const emuKey = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;
  await click(draw(view), `mirror-${emuKey}`);
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }));
  await view.pollFrame(view.activeMirror(), fakeCx());

  let tree = draw(view);
  const rail = byId(tree, "stage-rail");
  assert.ok(rail);
  assert.equal(call(tree, "stage-rail", "w"), 44);
  const androidIds = [
    "stage-rail-power", "stage-rail-vol-up", "stage-rail-vol-down",
    "stage-rail-shot", "stage-rail-zoom",
    "stage-rail-rotate-left", "stage-rail-rotate-right",
    "stage-rail-back", "stage-rail-home", "stage-rail-recents",
  ];
  for (const id of androidIds) {
    assert.ok(byId(rail, id), `Android rail has ${id}`);
    assert.ok(call(tree, id, "tooltip"), `${id} has tooltip`);
  }

  // Power (Shut down emulator for emulator-5554), Vol Up, Rotate Left run expected adb commands
  assert.equal(call(tree, "stage-rail-power", "tooltip"), "Shut down emulator");
  await click(tree, "stage-rail-power");
  assert.match(world.execs.at(-1)[1][1], /emu kill/);
  assert.equal(world.execs.at(-1)[1].at(-1), "emulator-5554");
  await click(draw(view), "stage-rail-vol-up");
  assert.deepEqual(world.execs.at(-1)[1].slice(-2), ["emulator-5554", "KEYCODE_VOLUME_UP"]);
  await click(draw(view), "stage-rail-rotate-left");
  assert.deepEqual(world.execs.at(-1)[1].slice(-2), ["emulator-5554", "3"]);

  // Zoom toggles 1x <-> 1.5x stage dimensions
  const baseW = call(tree, "stage-screen", "w");
  const baseH = call(tree, "stage-screen", "h");
  await click(tree, "stage-rail-zoom");
  tree = draw(view);
  assert.equal(call(tree, "stage-screen", "w"), Math.round(baseW * 1.5));
  assert.equal(call(tree, "stage-screen", "h"), Math.round(baseH * 1.5));
  await click(tree, "stage-rail-zoom");
  tree = draw(view);
  assert.equal(call(tree, "stage-screen", "w"), baseW);
  assert.equal(call(tree, "stage-screen", "h"), baseH);

  // iOS simulator rail only renders Screenshot and Zoom
  const iosView = setup();
  const simKey = deviceKey(null, "SIM-1");
  await click(draw(iosView), `mirror-${simKey}`);
  const iosTree = draw(iosView);
  const iosRail = byId(iosTree, "stage-rail");
  assert.ok(byId(iosRail, "stage-rail-shot"));
  assert.ok(byId(iosRail, "stage-rail-zoom"));
  for (const id of ["stage-rail-power", "stage-rail-vol-up", "stage-rail-vol-down", "stage-rail-rotate-left", "stage-rail-rotate-right", "stage-rail-back", "stage-rail-home", "stage-rail-recents"]) {
    assert.equal(byId(iosRail, id), null, `iOS rail omits ${id}`);
  }

  // Physical Android device keeps Power tooltip and KEYCODE_POWER
  const usbView = setup({ devices: [{ ...usb, state: "device" }] });
  const usbKey = deviceKey(null, usb.serial);
  await click(draw(usbView), `mirror-${usbKey}`);
  const usbTree = draw(usbView);
  assert.equal(call(usbTree, "stage-rail-power", "tooltip"), "Power");
  await click(usbTree, "stage-rail-power");
  assert.deepEqual(world.execs.at(-1)[1].slice(-2), [usb.serial, "KEYCODE_POWER"]);
});

test("multi-mirror tabs: 28px serial-tagged tabs with status dot and Stop x, single Pop out, no duplicate title header", async () => {
  const remoteEmu = { platform: "android", serial: "emulator-5556", state: "device", model: "sdk gphone64 arm64", emulator: true };
  const view = setup({ machines: [{ name: "orangepi", devices: [remoteEmu] }] });
  const emuKey = deviceKey(null, "emulator-5554");
  const simKey = deviceKey(null, "SIM-1");
  const remKey = deviceKey("orangepi", "emulator-5556");

  // Single mirror shows single-device header and no multi-tab bar
  await click(draw(view), `mirror-${emuKey}`);
  let tree = draw(view);
  assert.ok(byId(tree, "stage-header"), "single mirror renders stage-header");
  assert.equal(byId(tree, `stage-tab-${emuKey}`), null);

  // Add second (iOS) and third (remote Android) mirrors
  await click(tree, `mirror-${simKey}`);
  world.shared.set(MIRRORS, [
    ...world.shared.get(MIRRORS),
    { machine: "orangepi", serial: "emulator-5556", platform: "android", title: "sdk gphone64 arm64 (orangepi)", started: 1, tries: 0 },
  ]);
  tree = draw(view);

  // Duplicate single-device title header disappears; tab bar hosts Pop out on the right
  assert.equal(byId(tree, "stage-header"), null, "no duplicate single-device header when 2+ mirrors");
  assert.ok(byId(tree, "stage-tabs-bar"), "multi-mirror tab bar acts as header");
  assert.ok(byId(byId(tree, "stage-tabs-bar"), "stage-popout"), "Pop out sits on the right of the tab bar");

  // Tab geometry & labels
  const emuTab = byId(tree, `stage-tab-${emuKey}`);
  const simTab = byId(tree, `stage-tab-${simKey}`);
  const remTab = byId(tree, `stage-tab-${remKey}`);
  assert.equal(call(tree, `stage-tab-${emuKey}`, "h"), 28);
  assert.equal(call(tree, `stage-tab-${emuKey}`, "px"), 10);
  assert.equal(call(tree, `stage-tab-${emuKey}`, "text_size"), 12);
  assert.equal(call(tree, `stage-tab-${emuKey}`, "gap"), 6);
  assert.equal(call(tree, `stage-tab-${emuKey}`, "rounded"), 6);

  assert.ok(texts(emuTab).includes("Pixel 8 · 5554"), `emulator serial shortened: ${texts(emuTab)}`);
  assert.ok(texts(simTab).includes("iPhone 15 · SIM-1"), `plain serial kept: ${texts(simTab)}`);
  assert.ok(texts(remTab).includes("sdk gphone64 arm64 · 5556 · orangepi"), `remote includes machine: ${texts(remTab)}`);

  assert.ok(byId(emuTab, `stage-tab-dot-${emuKey}`), "status dot on left of tab");
  assert.ok(byId(emuTab, `stage-tab-stop-${emuKey}`), "Stop x button on right of tab");

  // Clicking Stop x stops only that mirror and propagates no tab switch
  let stopped = false;
  const cx = fakeCx();
  cx.stop_propagation = () => { stopped = true; };
  call(tree, `stage-tab-stop-${remKey}`, "on_click")({}, cx);
  await cx.idle();
  assert.equal(stopped, true, "Stop x stops click propagation");
  assert.deepEqual(world.shared.get(MIRRORS).map(m => m.serial), ["emulator-5554", "SIM-1"]);
});

test("collapsible device list toggle hides devices-list and gives its width back to stageFit", async () => {
  const view = setup({ props: { tab: true } });
  const emuKey = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;

  // Without a stage, list is always shown
  let tree = draw(view);
  assert.ok(byId(tree, "devices-list"));

  // Start mirror with landscape frame so maxWidth (not maxHeight) constrains stage-screen
  await click(tree, `mirror-${emuKey}`);
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 2400, deviceHeight: 1080, at: 1000 }));
  await view.pollFrame(view.activeMirror(), fakeCx());
  call(draw(view), "device-column", "on_size_change")({ width: 900, height: 800 }, fakeCx());

  tree = draw(view);
  assert.ok(byId(tree, "devices-toggle-list"));
  assert.equal(call(tree, "devices-toggle-list", "tooltip"), "Hide device list");
  assert.ok(byId(tree, "devices-list"));
  const widthWithList = call(tree, "stage-screen", "w");

  // Collapse list -> devices-list hidden, tooltip flips, stage grows by ~260px
  await click(tree, "devices-toggle-list");
  tree = draw(view);
  assert.equal(call(tree, "devices-toggle-list", "tooltip"), "Show device list");
  assert.equal(byId(tree, "devices-list"), null);
  const widthWithoutList = call(tree, "stage-screen", "w");
  assert.ok(widthWithoutList >= widthWithList + 200, `expected stage to reclaim sidebar width (${widthWithList} -> ${widthWithoutList})`);

  // Expand list again
  await click(tree, "devices-toggle-list");
  tree = draw(view);
  assert.ok(byId(tree, "devices-list"));
  assert.equal(call(tree, "stage-screen", "w"), widthWithList);
});

test("devices-list-sash resizes device list in stacked and wide 2-column layouts and persists size", async () => {
  const emuKey = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const metaPath = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}/meta.json`;

  // Stacked (panel) mode: vertical row resize sash
  const panelView = setup();
  await click(draw(panelView), `mirror-${emuKey}`);
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }));
  await panelView.pollFrame(panelView.activeMirror(), fakeCx());
  call(draw(panelView), "device-column", "on_size_change")({ width: 380, height: 700 }, fakeCx());

  let tree = draw(panelView);
  assert.ok(byId(tree, "devices-list-sash"));
  assert.equal(call(tree, "devices-list-sash", "h"), 6);
  const initListH = call(tree, "devices-list", "h");
  const initStageH = call(tree, "stage-screen", "h");

  // Drag sash upward (y: 480 -> 390) to grow list height by 90px
  call(tree, "devices-list-sash", "on_mouse_down")({ position: { x: 200, y: 480 } }, fakeCx());
  tree = draw(panelView);
  call(tree, "device-column", "on_mouse_move")({ position: { x: 200, y: 390 } }, fakeCx());
  call(draw(panelView), "device-column", "on_mouse_up")({}, fakeCx());

  tree = draw(panelView);
  assert.equal(call(tree, "devices-list", "h"), initListH + 90);
  assert.ok(call(tree, "stage-screen", "h") < initStageH, "stage shrinks when stacked list grows");
  assert.equal(world.shared.get("vscode-device.list-size")?.h, initListH + 90);

  // Wide tab mode: horizontal col resize sash
  const tabView = setup({ props: { tab: true } });
  await click(draw(tabView), `mirror-${emuKey}`);
  await tabView.pollFrame(tabView.activeMirror(), fakeCx());
  call(draw(tabView), "device-column", "on_size_change")({ width: 900, height: 800 }, fakeCx());

  tree = draw(tabView);
  assert.equal(call(tree, "devices-list-sash", "w"), 6);
  const initListW = call(tree, "devices-list", "w");

  // Drag sash left (x: 640 -> 560) to widen list by 80px
  call(tree, "devices-list-sash", "on_mouse_down")({ position: { x: 640, y: 300 } }, fakeCx());
  tree = draw(tabView);
  call(tree, "device-column", "on_mouse_move")({ position: { x: 560, y: 300 } }, fakeCx());
  call(draw(tabView), "device-column", "on_mouse_up")({}, fakeCx());

  tree = draw(tabView);
  assert.equal(call(tree, "devices-list", "w"), initListW + 80);
  assert.equal(world.shared.get("vscode-device.list-size")?.w, initListW + 80);
});

test("real-time scrcpy file control IPC sends down/move/up/scroll/key without spawning adb", async () => {
  const view = setup();
  const key = deviceKey(null, "emulator-5554");
  const dirKey = frameDirKey(null, "emulator-5554");
  const framesDir = `/tmp/herdr-home/mods/vscode-device/.frames/${dirKey}`;
  const metaPath = `${framesDir}/meta.json`;
  rmSync(framesDir, { recursive: true, force: true });
  mkdirSync(framesDir, { recursive: true });

  await click(draw(view), `mirror-${key}`);
  world.files.set(metaPath, JSON.stringify({ frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, ctrlReady: true, at: 1000 }));
  await view.pollFrame(view.activeMirror(), fakeCx());

  world.execCalls = [];
  const tree = draw(view);
  const bounds = { x: 0, y: 0, width: 189, height: 420 };

  const cx = fakeCx();
  call(tree, "stage-hit", "on_mouse_down")({ local_position: { x: 94.5, y: 210 }, bounds }, cx);
  await cx.idle();
  call(tree, "stage-hit", "on_mouse_move")({ position: { x: 94.5, y: 105 }, bounds }, cx);
  await cx.idle();
  call(tree, "stage-hit", "on_mouse_up")({ position: { x: 94.5, y: 105 }, bounds }, cx);
  await cx.idle();
  call(tree, "stage-hit", "on_scroll_wheel")({ local_position: { x: 94.5, y: 210 }, bounds, delta: { x: 0, y: -20 } }, cx);
  await cx.idle();
  call(tree, "stage-rail-home", "on_click")({}, cx);
  await cx.idle();

  assert.equal(world.execCalls.length, 0, "no adb shell input processes spawned when ctrlReady is true");
  const files = readdirSync(framesDir).filter(f => /^c-\d+\.json$/.test(f)).sort();
  assert.equal(files.length, 5);
  const msgs = files.map(f => JSON.parse(readFileSync(`${framesDir}/${f}`, "utf8")));
  assert.deepEqual(msgs.map(m => [m.type, m.action ?? null]), [
    ["touch", "down"],
    ["touch", "move"],
    ["touch", "up"],
    ["scroll", null],
    ["key", null],
  ]);
  assert.equal(msgs[4].keycode, 3);
  rmSync(framesDir, { recursive: true, force: true });
});
