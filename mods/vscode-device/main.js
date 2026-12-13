// Devices (layouts/vscode.json): Android devices and emulators (adb) and booted iOS simulators, on this computer and on
// the machines Herdr reaches, as a column right of the side panel (`device-panel`, the tab bar's Devices button) or as
// a first-class main-area tab (`props { tab: true }`, with a 2-column stage + list layout when wide).
// Mirror streams the device screen into the Embedded Screen Stage at the top of this column (Android: scrcpy-server ->
// ffmpeg JPEG frames with tap/swipe/scroll input; iOS: local simctl JPEG frames), with an optional Pop out button to
// open a separate scrcpy / Simulator window.
// Two copies: the floating `device-watch` block (props { watch: true }, always loaded, draws nothing) runs the
// background pass (watch.js); the column draws from what it shares.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import * as fs from "fs/promises";
import { exec, hc, run, notify, shared, setShared, spaces, layout, theme, props, openOverlay, readTextFile, appHome,
  nextCommand, checking, window } from "herdr";
import { createWatcher, stopMirror, STATE, MIRRORS, FOCUS, KICK, COLUMN, PASS_MS } from "./watch.js";
import { deviceKey, deviceName, deviceKind, stateNote, isReady } from "./devices.js";
import { mirrorReach, popoutArgv, popoutName, hcRunArgs, parseTunnel, fnv } from "./remote.js";
import { frameDirKey, frameRelPath, advanceFrameState, markFrameRendered } from "./frames.js";
import { fitStageSize, targetMaxSize, mapPointerToDevice, classifyGesture, scrollToSwipe } from "./pointer.js";
import { keyCommand, powerCommand, rotateCommand, screenshotCommand, shotName, linkCommand, logArgv, simulatorCommand,
  tapCommand, swipeCommand, REDUCE_MOTION } from "./actions.js";

const ICON = "mods/vscode-device/device.svg", CHEVRON = { open: "mods/vscode-device/chevron-down.svg", closed: "mods/vscode-device/chevron.svg" };
const RAIL_ICON = (name) => `mods/vscode-device/icons/${name}.svg`;
const RAIL_W = 52; // 44px vertical icon rail + 8px gap beside stage-screen
// vscode-viewer's image.js IMAGE_OPEN: { file, on, at } shows that picture in the Image Viewer column.
const IMAGE_OPEN = "vscode-viewer.image-open";
// The row's actions, open under it (px): the keys row, the link row, padding.
const ACTIONS_H = 78;
// Android's six action buttons wrap onto a second line below this column width (px); the card grows by one line.
const ACTIONS_WRAP = 410, ACTIONS_LINE = 28;
const FRAME_POLL_MS = 16;
const FRAME_POLL_INACTIVE_MS = 100;
const FRAME_WARM_MS = 120;
const FRAME_WARM_INACTIVE_MS = 180;
const MOVE_THROTTLE_MS = 25;
const SCROLL_THROTTLE_MS = 60;
const ANDROID_KEYCODES = { home: 3, back: 4, recents: 187, power: 26, "vol-up": 24, "vol-down": 25 };
const RESIZE_DEBOUNCE_MS = 600;
const LIST_SIZE = "vscode-device.list-size";
const LIST_W_DEFAULT = 260, LIST_W_MIN = 180, LIST_W_MAX = 480;
const LIST_H_DEFAULT = 180, LIST_H_MIN = 80;
const LIST_SASH = 6;
const findNode = (n, id) => n?.id === id ? n : (n?.children ?? []).map(c => findNode(c, id)).find(Boolean) ?? null;
const activeMachine = () => spaces().find(s => s.active)?.machine ?? null;
const isNodeShown = (tree, id) => { const n = findNode(tree, id); return Boolean(n && !n.hidden); };
const columnShown = () => isNodeShown(layout(), COLUMN);
const shortSerial = (serial) => /^emulator-(\d+)$/.exec(String(serial ?? ""))?.[1] ?? String(serial ?? "");
function stageTabLabel(item, state) {
  const dev = (state?.machines ?? []).find(x => x.name === item.machine)?.devices?.find(x => x.serial === item.serial);
  const name = dev ? deviceName(dev) : String(item.title ?? item.serial).replace(/\s+\([^)]*\)$/, "");
  const tag = shortSerial(item.serial);
  const base = name === item.serial || name === tag ? name : `${name} · ${tag}`;
  return item.machine ? `${base} · ${item.machine}` : base;
}

// The floating copy: the background pass, the mod commands, the cleanup.
class Watch {
  constructor(cx) {
    this.kick = shared(KICK);
    if (checking()) return;
    this.watcher = createWatcher({
      exec, hc, run, notify, shared, setShared, appHome,
      readSettings: () => readTextFile(`${appHome()}/vscode-settings.json`),
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const shown = columnShown();
        await this.watcher.pass(activeMachine(), shown);
        const active = shown || (shared(MIRRORS) ?? []).length > 0;
        await cx.sleep(window()?.visible === false ? PASS_MS * 6 : active ? PASS_MS : PASS_MS * 3);
      }
    });
    cx.spawn(async () => { for (;;) this.watcher.command(await nextCommand(), activeMachine()); });
  }
  render(cx) {
    if (!this.watcher) return div();
    this.watcher.watchShown(columnShown());
    const kick = shared(KICK);
    if (kick !== this.kick) { this.kick = kick; cx.spawn(async () => this.watcher.pass(activeMachine(), columnShown())); }
    return div();
  }
  close() { return this.watcher?.close(); }
}

export default class Devices extends View {
  init(_props, cx) {
    const p = { ...props(), ..._props };
    if (p.watch) return void (this.watch = new Watch(cx));
    this.isTab = Boolean(p.tab);
    this.open = null;                  // device key whose row actions show
    this.stageKey = p.stageKey ?? null; // device key currently shown in the Embedded Screen Stage
    this.zoomed = false;               // 1x <-> 1.5x stage zoom toggle
    this.listOpen = true;              // collapsible device list while a stage is active
    const savedList = shared(LIST_SIZE);
    this.listW = Number.isFinite(savedList?.w) ? savedList.w : LIST_W_DEFAULT;
    this.listH = Number.isFinite(savedList?.h) ? savedList.h : LIST_H_DEFAULT;
    this.listDrag = null;              // { axis: "x" | "y", start, orig } while dragging list sash
    this.width = null;
    this.height = null;
    this.frames = new Map();           // deviceKey -> { frame, stableFrame, warmingFrame, warmingAt, warmReady, deviceWidth, deviceHeight, at }
    this.down = null;                  // active pointer press on the stage screen
    this.screenBounds = null;          // cached stage-hit bounds for move/release fallback
    this.lastMoveAt = 0;               // pointer move throttle timestamp
    this.lastScrollAt = 0;             // scroll wheel throttle timestamp
    this.ctrlSeq = 0;                  // monotonic counter for file-based control IPC
    this.resizeSeq = 0;
    this.pendingMax = null;            // { key, maxSize } debounced resolution update
    this.busy = new Set();             // "<key> <action>" running
    this.scope = "active";             // "active": active space's machine | "all": every machine
    // InputStates must be created only in init() (Herdr rejects creating one during render).
    this.linkTo = null;
    this.link = InputState.new({ placeholder: "Deep link or URL (myapp://path)" });
    this.link.on("submit", (_e, cx) => { const url = this.link.value().trim(); if (url) this.linkTo?.(url, cx); });
    this.stageLinkTo = null;
    this.stageLink = InputState.new({ placeholder: "Deep link or URL (myapp://path)" });
    this.stageLink.on("submit", (_e, cx) => { const url = this.stageLink.value().trim(); if (url) this.stageLinkTo?.(url, cx); });
    this.focusAt = shared(FOCUS)?.at ?? null;
    this.reduce = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      const r = await exec(...REDUCE_MOTION).catch(() => null);
      this.reduce = r?.stdout?.trim() === "1";
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const m = this.activeMirror();
        if (!this.shouldPoll(m)) {
          await cx.sleep(300);
          continue;
        }
        await this.pollFrame(m, cx);
        await cx.sleep(this.framePollPolicy().pollMs);
      }
    });
  }

  close() {
    return this.watch?.close();
  }

  framePollPolicy() {
    return window()?.active === false
      ? { pollMs: FRAME_POLL_INACTIVE_MS, warmMs: FRAME_WARM_INACTIVE_MS }
      : { pollMs: FRAME_POLL_MS, warmMs: FRAME_WARM_MS };
  }

  shouldPoll(m = this.activeMirror()) {
    if (!m || window()?.visible === false) return false;
    return this.isTab ? true : columnShown();
  }

  openInTab() {
    const active = this.activeMirror();
    const stageKey = this.stageKey ?? (active ? deviceKey(active.machine, active.serial) : undefined);
    run("tab.new", { name: "Devices", mod: "vscode-device", props: { tab: true, stageKey } });
    run("layout.hide", { id: COLUMN });
  }

  activeMirror() {
    const mirrors = shared(MIRRORS) ?? [];
    if (!mirrors.length) return null;
    if (this.stageKey) {
      const found = mirrors.find(m => deviceKey(m.machine, m.serial) === this.stageKey);
      if (found) return found;
    }
    return mirrors[0];
  }

  clampListW(w) {
    return Math.round(Math.max(LIST_W_MIN, Math.min(LIST_W_MAX, Math.max(LIST_W_MIN, (this.width ?? 900) - 320), w)));
  }

  clampListH(h) {
    return Math.round(Math.max(LIST_H_MIN, Math.min(Math.max(LIST_H_MIN + 40, (this.height ?? 600) - 280), h)));
  }

  stageFit(meta = null) {
    const wide = this.isTab && (this.width ?? 0) >= 680;
    const listW = this.clampListW(this.listW);
    const listH = this.clampListH(this.listH);
    const listSide = wide && this.listOpen ? listW + LIST_SASH : 0;
    const maxW = wide ? Math.max(220, (this.width ?? 900) - listSide - 32 - RAIL_W) : Math.max(180, (this.width ?? 360) - 24 - RAIL_W);
    const maxH = wide || !this.listOpen
      ? Math.max(260, (this.height ?? 600) - 150)
      : (this.height ? Math.max(180, this.height - 36 - LIST_SASH - listH - 110) : 420);
    const fit = fitStageSize({ deviceWidth: meta?.deviceWidth, deviceHeight: meta?.deviceHeight, maxWidth: maxW, maxHeight: maxH });
    return this.zoomed ? { width: Math.round(fit.width * 1.5), height: Math.round(fit.height * 1.5) } : fit;
  }

  scheduleResize(key, machine, serial, maxSize, cx) {
    if (this.pendingMax?.key === key && this.pendingMax.maxSize === maxSize) return;
    const seq = ++this.resizeSeq;
    this.pendingMax = { key, maxSize };
    cx.spawn(async (cx) => {
      await cx.sleep(RESIZE_DEBOUNCE_MS);
      if (this.resizeSeq !== seq) return;
      this.pendingMax = null;
      const list = shared(MIRRORS) ?? [];
      const idx = list.findIndex(w => w.machine === machine && w.serial === serial);
      if (idx < 0 || (list[idx].maxSize ?? 1080) === maxSize) return;
      const next = list.slice();
      next[idx] = { ...next[idx], maxSize };
      setShared(MIRRORS, next);
      setShared(KICK, Date.now());
    });
  }

  async pollFrame(mirror, cx) {
    if (!mirror) return;
    const key = deviceKey(mirror.machine, mirror.serial);
    const dirKey = frameDirKey(mirror.machine, mirror.serial);
    const metaPath = `${appHome()}/mods/vscode-device/.frames/${dirKey}/meta.json`;
    const raw = await fs.readFile(metaPath, "utf8").catch(() => readTextFile(metaPath).catch(() => null));
    if (!raw) return;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed?.frame) return;
    if (!(shared(MIRRORS) ?? []).some(w => w.machine === mirror.machine && w.serial === mirror.serial)) return;
    const prev = this.frames.get(key);
    if (prev?.frame !== parsed.frame || prev?.deviceWidth !== parsed.deviceWidth || prev?.deviceHeight !== parsed.deviceHeight || prev?.ctrlReady !== parsed.ctrlReady) {
      this.frames.set(key, advanceFrameState(prev, parsed));
      cx.notify();
    }
  }

  act(key, action, cx, work) {
    const id = `${key} ${action}`;
    if (this.busy.has(id)) return;
    this.busy.add(id);
    cx.notify();
    cx.spawn(async (cx) => {
      try { await work(); }
      catch (e) { notify({ title: "Devices", body: String(e?.message ?? e).slice(0, 300), level: "error" }); }
      finally { this.busy.delete(id); cx.notify(); }
    });
  }

  // One command on the device's machine; a non-zero exit is an error with its stderr.
  async runOn(machine, [program, args]) {
    const r = await exec(program, args, { on: machine, timeout: 30000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim());
    return r.stdout;
  }

  pointerToDevice(e, dw, dh, fit) {
    if (e?.bounds?.width > 0 && e?.bounds?.height > 0) this.screenBounds = e.bounds;
    const b = (e?.bounds?.width > 0 && e?.bounds?.height > 0) ? e.bounds : this.screenBounds;
    const lp = e?.local_position ?? (e?.position && b && Number.isFinite(b.x) && Number.isFinite(b.y)
      ? { x: e.position.x - b.x, y: e.position.y - b.y }
      : null);
    return mapPointerToDevice(lp, b ?? { width: fit.width, height: fit.height }, dw, dh);
  }

  // Sends a real-time control message via file IPC in `.frames/<dirKey>/c-NNNNNN.json`; returns false if unavailable.
  sendControl(dirKey, msg, cx) {
    if (!dirKey) return false;
    const seq = String(++this.ctrlSeq).padStart(6, "0");
    const file = `${appHome()}/mods/vscode-device/.frames/${dirKey}/c-${seq}.json`;
    const body = JSON.stringify(msg);
    cx.spawn(async () => {
      try { await fs.writeFile(file, body); } catch {}
    });
    return true;
  }

  // Fire-and-forget touch/swipe input without blocking rapid gestures.
  sendInput(machine, command, cx) {
    cx.spawn(async () => {
      try { await this.runOn(machine, command); }
      catch (e) { notify({ title: "Devices", body: String(e?.message ?? e).slice(0, 200), level: "error" }); }
    });
  }

  // Pop out the active mirror into an external Simulator or scrcpy window.
  popOut(mirror, cx) {
    const key = deviceKey(mirror.machine, mirror.serial);
    if (mirror.platform === "ios") {
      this.act(key, "popout", cx, () => this.runOn(mirror.machine ?? null, simulatorCommand(mirror.serial)));
      return;
    }
    this.act(key, "popout", cx, async () => {
      let tunnel = null;
      if (mirror.machine) {
        const ls = await hc(["ls", "--json"]).catch(() => null);
        if (ls?.code === 0) {
          try {
            const list = JSON.parse(ls.stdout);
            const h = fnv(mirror.machine);
            for (const term of list?.terminals ?? []) {
              if (term.state !== "live") continue;
              const t = parseTunnel(term.name);
              if (t && t.hash === h) { tunnel = t; break; }
            }
          } catch {}
        }
        if (!tunnel) throw new Error(`SSH tunnel to ${mirror.machine} isn't ready yet`);
      }
      const name = popoutName(mirror.machine, mirror.serial);
      const r = await hc(hcRunArgs(name, popoutArgv(mirror.serial, mirror.title, tunnel)));
      if (r.code !== 0) throw new Error((r.stderr || r.stdout || "Failed to launch scrcpy").trim());
    });
  }

  screenshot(key, d, machine, cx) {
    this.act(key, "shot", cx, async () => {
      const file = (await this.runOn(machine, screenshotCommand(d, shotName(d.serial, new Date())))).trim();
      if (!file) throw new Error("The screenshot came back empty");
      setShared(IMAGE_OPEN, { file, on: machine, at: Date.now() });
      run("layout.show", { id: "image-panel" });
      notify({ title: "Screenshot saved", body: file, level: "success", timeout: 3000 });
    });
  }

  // The log in a new tab of a space on the device's machine (the shown one when it is there).
  log(d, machine) {
    const space = spaces().find(s => s.active && (s.machine ?? null) === machine) ?? spaces().find(s => (s.machine ?? null) === machine);
    if (space) run("tab.new", { space: space.id, name: `${d.platform === "ios" ? "log" : "logcat"} ${deviceName(d)}`, argv: logArgv(d) });
  }

  render(cx) {
    if (this.watch) return this.watch.render(cx);
    const t = theme(), state = shared(STATE), mirrors = shared(MIRRORS) ?? [], tree = layout();
    const isTab = this.isTab;
    const wide = isTab && (this.width ?? 0) >= 680;
    const active = activeMachine();
    const activeStageMirror = this.activeMirror();
    const stagedKey = activeStageMirror ? deviceKey(activeStageMirror.machine, activeStageMirror.serial) : null;
    const focus = shared(FOCUS);
    if (focus?.at && focus.at !== this.focusAt) {
      this.focusAt = focus.at;
      if (focus.key !== stagedKey) this.open = focus.key;
    }
    const machines = (state?.machines ?? []).filter(m => this.scope === "all" ? m.state === "connected" : m.name === active);
    const count = machines.reduce((n, m) => n + m.devices.filter(isReady).length, 0);
    const deps = state?.deps ?? state?.scrcpy ?? null;
    const motion = (el, prop, ms) => this.reduce ? el : el.transition(prop, { duration: ms, easing: "ease-out" });

    const ghost = (id, label, onClick, { disabled = false, tip = null, busy = false } = {}) =>
      div().id(id).h(24).px(8).flex().flex_none().items_center().rounded(5).text_size(12)
        .text_color(disabled ? t.dim : t.foreground).border_1().border_color(t.border)
        .when(!disabled && !busy, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
        .when(busy && !this.reduce, el => el.loop("opacity", { from: 0.45, to: 1, period: 900 }))
        .when(Boolean(tip), el => el.tooltip(tip)).accessibility_label(label).child(label);

    const renderStage = () => {
      if (!activeStageMirror) return null;
      const m = activeStageMirror;
      const key = deviceKey(m.machine, m.serial);
      const dirKey = frameDirKey(m.machine, m.serial);
      const meta = this.frames.get(key) ?? null;
      const live = Boolean(meta?.frame);
      const android = (m.platform ?? "android") === "android";
      const dObj = (state?.machines ?? []).find(x => x.name === m.machine)?.devices?.find(x => x.serial === m.serial)
        ?? { platform: m.platform ?? "android", serial: m.serial, model: m.title };
      const busy = (a) => this.busy.has(`${key} ${a}`);
      const runAct = (a, command) => (cx) => this.act(key, a, cx, () => this.runOn(m.machine, command));
      const space = spaces().some(s => (s.machine ?? null) === m.machine);
      this.stageLinkTo = (url, cx) => runAct("link", linkCommand(dObj, url))(cx);

      const fit = this.stageFit(meta);
      if (android) {
        const wantMax = targetMaxSize(fit.width, fit.height);
        const curMax = m.maxSize ?? 1080;
        if (wantMax !== curMax) this.scheduleResize(key, m.machine, m.serial, wantMax, cx);
        else if (this.pendingMax?.key === key) { this.resizeSeq += 1; this.pendingMax = null; }
      }
      const dw = meta?.deviceWidth ?? 1080;
      const dh = meta?.deviceHeight ?? 2400;

      const dot = div().size(7).rounded(4).flex_none()
        .bg(live ? (t.ansi2 ?? "#73c991") : t.accent)
        .when(!live && !this.reduce, el => el.loop("opacity", { from: 0.35, to: 1, period: 1000 }));

      const popoutBtn = ghost("stage-popout", "Pop out", (cx) => this.popOut(m, cx),
        { busy: busy("popout"), tip: android ? "Open in a separate scrcpy window" : "Open in the Simulator app" });

      const stopOne = (item, ik, cx) => {
        this.frames.delete(ik);
        if (this.stageKey === ik) this.stageKey = null;
        stopMirror({ shared, setShared, hc }, item.machine, item.serial);
        cx.notify();
      };

      const multiHeader = mirrors.length > 1
        ? h_flex().id("stage-tabs-bar").flex_none().px(10).py(6).gap(6).items_center()
          .child(h_flex().flex_1().min_w(0).gap(6).flex_wrap().children(mirrors.map(item => {
            const ik = deviceKey(item.machine, item.serial);
            const sel = ik === key;
            const itemLive = Boolean(this.frames.get(ik)?.frame || item.started);
            const tabDot = div().id(`stage-tab-dot-${ik}`).size(6).rounded(3).flex_none()
              .bg(itemLive ? (t.ansi2 ?? "#73c991") : t.accent)
              .when(!itemLive && !this.reduce, el => el.loop("opacity", { from: 0.35, to: 1, period: 1000 }));
            const tabStop = div().id(`stage-tab-stop-${ik}`).size(16).flex().flex_none().items_center().justify_center()
              .rounded(4).text_size(12).text_color(t.dim).cursor_pointer()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Stop mirroring").accessibility_label("Stop mirroring")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); stopOne(item, ik, cx); })
              .child("×");
            return h_flex().id(`stage-tab-${ik}`).h(28).px(10).gap(6).items_center().rounded(6).text_size(12)
              .bg(sel ? t.selected : t.background).text_color(sel ? t.foreground : t.muted)
              .border_1().border_color(sel ? t.accent : t.border)
              .when(!sel, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.stageKey = ik; cx.notify(); }))
              .child(tabDot)
              .child(div().truncate().max_w(220).child(stageTabLabel(item, state)))
              .child(tabStop);
          })))
          .child(popoutBtn)
        : null;

      if (live && meta) markFrameRendered(meta, Date.now(), { warmMs: this.framePollPolicy().warmMs });
      const screenBox = div().id("stage-screen").w(fit.width).h(fit.height).relative().flex().items_center().justify_center()
        .rounded(8).overflow_hidden().bg("#111318").border_1().border_color(t.border)
        .when(live && Boolean(meta?.stableFrame) && meta.stableFrame !== meta.frame, el => el.child(image(frameRelPath(dirKey, meta.stableFrame)).id("stage-image-prev").absolute().left(0).top(0).size_full()))
        .when(live && Boolean(meta?.warmingFrame) && meta.warmingFrame !== meta.frame && meta.warmingFrame !== meta.stableFrame, el => el.child(image(frameRelPath(dirKey, meta.warmingFrame)).id("stage-image-warm").absolute().left(0).top(0).size_full()))
        .when(live, el => el.child(image(frameRelPath(dirKey, meta.frame)).id("stage-image").absolute().left(0).top(0).size_full()))
        .when(!live, el => el.child(div().text_size(12).text_color(t.dim)
          .when(!this.reduce, s => s.loop("opacity", { from: 0.45, to: 1, period: 1100 }))
          .child("Starting screen…")))
        .when(android, el => el.child(div().id("stage-hit").absolute().left(0).top(0).w(fit.width).h(fit.height).bg("#00000001").cursor_pointer()
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            const pt = this.pointerToDevice(e, dw, dh, fit);
            const dbg = JSON.stringify({ pos: e?.position ?? null, local: e?.local_position ?? null, bounds: e?.bounds ?? null, pt, dw, dh, fit, ctrlReady: Boolean(meta?.ctrlReady), at: Date.now() });
            cx.spawn(() => fs.writeFile(`${appHome()}/mods/vscode-device/.frames/${dirKey}/touch-debug.json`, dbg).catch(() => {}));
            if (!pt) return;
            const b = e?.bounds ?? this.screenBounds;
            const lp = e?.local_position ?? (e?.position && b ? { x: e.position.x - b.x, y: e.position.y - b.y } : { x: 0, y: 0 });
            this.down = { key, dirKey, machine: m.machine, serial: m.serial, dw, dh, fit, ctrlReady: Boolean(meta?.ctrlReady), localX: lp.x, localY: lp.y, deviceX: pt.x, deviceY: pt.y, at: Date.now() };
            this.lastMoveAt = 0;
            if (meta?.ctrlReady) this.sendControl(dirKey, { type: "touch", action: "down", x: pt.x, y: pt.y }, cx);
          })
          .on_mouse_move((e, cx) => {
            if (!this.down || this.down.key !== key || !meta?.ctrlReady) return;
            const now = Date.now();
            if (now - this.lastMoveAt < MOVE_THROTTLE_MS) return;
            const pt = this.pointerToDevice(e, dw, dh, fit);
            if (!pt) return;
            this.lastMoveAt = now;
            this.sendControl(dirKey, { type: "touch", action: "move", x: pt.x, y: pt.y }, cx);
          })
          .on_mouse_up("left", (e, cx) => {
            cx.stop_propagation();
            const down = this.down;
            this.down = null;
            if (!down || down.key !== key) return;
            const pt = this.pointerToDevice(e, dw, dh, fit);
            if (!pt) return;
            if (meta?.ctrlReady && this.sendControl(dirKey, { type: "touch", action: "up", x: pt.x, y: pt.y }, cx)) return;
            const b = e?.bounds ?? this.screenBounds;
            const lp = e?.local_position ?? (e?.position && b ? { x: e.position.x - b.x, y: e.position.y - b.y } : { x: down.localX, y: down.localY });
            const g = classifyGesture(down, { localX: lp.x, localY: lp.y, deviceX: pt.x, deviceY: pt.y, at: Date.now() });
            if (!g) return;
            if (g.kind === "tap") this.sendInput(m.machine, tapCommand(m.serial, g.x, g.y), cx);
            else this.sendInput(m.machine, swipeCommand(m.serial, g.x1, g.y1, g.x2, g.y2, g.durationMs), cx);
          })
          .on_scroll_wheel((e, cx) => {
            const now = Date.now();
            if (now - this.lastScrollAt < SCROLL_THROTTLE_MS) return;
            if (meta?.ctrlReady) {
              const dx = e.delta?.x ?? 0, dy = e.delta?.y ?? 0;
              const h = Math.max(-1, Math.min(1, dx / 40)), v = Math.max(-1, Math.min(1, dy / 40));
              if (h === 0 && v === 0) return;
              const pt = this.pointerToDevice(e, dw, dh, fit) ?? { x: Math.round(dw / 2), y: Math.round(dh / 2) };
              this.lastScrollAt = now;
              this.sendControl(dirKey, { type: "scroll", x: pt.x, y: pt.y, h, v }, cx);
              return;
            }
            const sw = scrollToSwipe(e, dw, dh);
            if (!sw) return;
            this.lastScrollAt = now;
            this.sendInput(m.machine, swipeCommand(m.serial, sw.x1, sw.y1, sw.x2, sw.y2, sw.durationMs), cx);
          })));

      const railBtn = (id, iconName, tip, onClick, { isBusy = false, active = false } = {}) =>
        div().id(id).size(36).flex().flex_none().items_center().justify_center().rounded(7)
          .text_color(active ? t.foreground : t.muted)
          .when(active, el => el.bg(t.selected).border_1().border_color(t.accent))
          .when(!isBusy, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => onClick(cx)))
          .when(isBusy && !this.reduce, el => el.loop("opacity", { from: 0.45, to: 1, period: 900 }))
          .tooltip(tip).accessibility_label(tip)
          .child(svg(RAIL_ICON(iconName)).size(20));

      const runKey = (k) => (cx) => {
        if (meta?.ctrlReady && this.sendControl(dirKey, { type: "key", keycode: ANDROID_KEYCODES[k] }, cx)) return;
        runAct(k, keyCommand(m.serial, k))(cx);
      };

      const isEmulator = Boolean(dObj?.emulator || /^emulator-/.test(String(m.serial ?? "")));
      const onPower = isEmulator
        ? (cx) => this.act(key, "power", cx, async () => {
            await this.runOn(m.machine, powerCommand(m.serial));
            setShared(KICK, Date.now());
          })
        : runKey("power");

      const stageRail = v_flex().id("stage-rail").w(44).flex_none().py(6).gap(4).items_center().rounded(10).bg(t.background).border_1().border_color(t.border)
        .when(android, el => el
          .child(railBtn("stage-rail-power", "power", isEmulator ? "Shut down emulator" : "Power", onPower, { isBusy: busy("power") }))
          .child(railBtn("stage-rail-vol-up", "vol-up", "Volume Up", runKey("vol-up"), { isBusy: busy("vol-up") }))
          .child(railBtn("stage-rail-vol-down", "vol-down", "Volume Down", runKey("vol-down"), { isBusy: busy("vol-down") })))
        .child(railBtn("stage-rail-shot", "camera", "Screenshot", (cx) => this.screenshot(key, dObj, m.machine, cx), { isBusy: busy("shot") }))
        .child(railBtn("stage-rail-zoom", this.zoomed ? "zoom-out" : "zoom-in", this.zoomed ? "Reset zoom (1x)" : "Zoom in (1.5x)",
          (cx) => { this.zoomed = !this.zoomed; cx.notify(); }, { active: this.zoomed }))
        .when(android, el => el
          .child(railBtn("stage-rail-rotate-left", "rotate-left", "Rotate Left", runAct("rotate-left", rotateCommand(m.serial, "left")), { isBusy: busy("rotate-left") }))
          .child(railBtn("stage-rail-rotate-right", "rotate-right", "Rotate Right", runAct("rotate-right", rotateCommand(m.serial, "right")), { isBusy: busy("rotate-right") }))
          .child(railBtn("stage-rail-back", "nav-back", "Back", runKey("back"), { isBusy: busy("back") }))
          .child(railBtn("stage-rail-home", "nav-home", "Home", runKey("home"), { isBusy: busy("home") }))
          .child(railBtn("stage-rail-recents", "nav-recents", "Recents", runKey("recents"), { isBusy: busy("recents") })));

      const stageControls = h_flex().id("stage-controls").px(10).pb(8).h(34).gap(6).items_center()
        .child(ghost("stage-log", android ? "Logcat" : "Log", () => this.log(dObj, m.machine),
          { disabled: !space, tip: space ? "Follow its log in a new tab" : `Open a space on ${m.machine} first` }))
        .child(div().id("stage-link-field").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.stageLink).h_full().w_full().text_size(12).text_color(t.foreground)))
        .child(ghost("stage-link-open", "Open", (cx) => { const url = this.stageLink.value().trim(); if (url) runAct("link", linkCommand(dObj, url))(cx); }, { busy: busy("link") }));

      const showList = this.listOpen;
      const twoColStage = wide && showList;
      return v_flex().id("device-stage").bg(t.raised).border_color(t.border)
        .flex_1().min_w(0).min_h(0)
        .when(wide || !showList, el => el.h_full())
        .when(twoColStage, el => el.border_r(1))
        .when(!wide && showList, el => el.border_b(1))
        .when(Boolean(multiHeader), el => el.child(multiHeader))
        .when(!multiHeader, el => el.child(h_flex().id("stage-header").h(32).flex_none().px(10).gap(6).items_center()
          .child(dot)
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(m.title ?? deviceName(dObj)))
          .child(popoutBtn)
          .child(ghost("stage-stop", "Stop", (cx) => stopOne(m, key, cx), { tip: "Stop mirroring" }))))
        .child(h_flex().px(10).pb(8).gap(8).justify_center().items_center().flex_1().min_h(0)
          .child(screenBox)
          .child(stageRail))
        .child(stageControls);
    };

    const row = (m, d) => {
      const machine = m.name, key = deviceKey(machine, d.serial), ready = isReady(d);
      const wanted = mirrors.find(w => w.machine === machine && w.serial === d.serial);
      const isStaged = Boolean(stagedKey && key === stagedKey);
      const open = !isStaged && this.open === key;
      const reach = mirrorReach(machine, { via: m.kind === "via", state: m.state, target: m.target }, deps, d.platform);
      const note = stateNote(d), android = d.platform === "android";
      const busy = (a) => this.busy.has(`${key} ${a}`);
      const runAct = (a, command) => (cx) => this.act(key, a, cx, () => this.runOn(machine, command));

      // Mirror -> Starting… -> Viewing (on staged row) or View (switch stage to another running mirror).
      const mirrorButton = !ready ? null : motion(
        div().id(`mirror-${key}`).w(72).h(24).flex().flex_none().items_center().justify_center().rounded(5).text_size(12),
        "opacity",
        160,
      )
        .when(Boolean(wanted) && isStaged, el => el.bg(t.selected).text_color(t.foreground).border_1().border_color(t.accent)
          .tooltip(wanted.started ? "Showing in stage" : "Starting stream…")
          .when(!wanted.started && !this.reduce, el => el.loop("opacity", { from: 0.55, to: 1, period: 1100 })))
        .when(Boolean(wanted) && !isStaged, el => el.bg(t.selected).text_color(t.foreground).border_1().border_color(t.border).cursor_pointer()
          .hover(s => s.bg(t.hover)).tooltip(wanted.started ? "Show in stage" : "Starting stream…")
          .on_click((_e, cx) => {
            this.stageKey = key;
            if (this.open === key) this.open = null;
            cx.notify();
          })
          .when(!wanted.started && !this.reduce, el => el.loop("opacity", { from: 0.55, to: 1, period: 1100 })))
        .when(!wanted && reach.ok, el => el.bg(t.accent).text_color(t.accent_foreground ?? t.background).cursor_pointer()
          .hover(s => s.opacity(0.9)).tooltip("Stream its screen inside this panel")
          .on_click((_e, cx) => {
            this.stageKey = key;
            if (this.open === key) this.open = null;
            const initFit = this.stageFit(this.frames.get(key) ?? null);
            setShared(MIRRORS, [...(shared(MIRRORS) ?? []), {
              machine,
              serial: d.serial,
              platform: d.platform,
              deviceName: deviceName(d),
              title: `${deviceName(d)} (${machine ?? "this computer"})`,
              ...(d.platform === "android" ? { maxSize: targetMaxSize(initFit.width, initFit.height) } : {}),
              started: 0,
              tries: 0,
            }]);
            setShared(KICK, Date.now());
            cx.notify();
          }))
        .when(!wanted && !reach.ok, el => el.text_color(t.dim).border_1().border_color(t.border).tooltip(reach.why))
        .child(wanted ? (wanted.started ? (isStaged ? "Viewing" : "View") : "Starting…") : "Mirror");

      if (open) this.linkTo = (url, cx) => runAct("link", linkCommand(d, url))(cx);
      const space = spaces().some(s => (s.machine ?? null) === machine);
      const actions = h_flex().gap(4).flex_wrap()
        .when(android, el => el.child(ghost(`home-${key}`, "Home", runAct("home", keyCommand(d.serial, "home")), { busy: busy("home") }))
          .child(ghost(`back-${key}`, "Back", runAct("back", keyCommand(d.serial, "back")), { busy: busy("back") }))
          .child(ghost(`recents-${key}`, "Recents", runAct("recents", keyCommand(d.serial, "recents")), { busy: busy("recents") }))
          .child(ghost(`rotate-${key}`, "Rotate", runAct("rotate", rotateCommand(d.serial)), { busy: busy("rotate"), tip: "A quarter turn (turns auto-rotate off)" })))
        .child(ghost(`shot-${key}`, "Screenshot", (cx) => this.screenshot(key, d, machine, cx), { busy: busy("shot"), tip: "Save a PNG and show it in the Image Viewer" }))
        .child(ghost(`log-${key}`, android ? "Logcat" : "Log", () => this.log(d, machine),
          { disabled: !space, tip: space ? "Follow its log in a new tab" : `Open a space on ${machine} first` }));
      const link = open ? this.link : null;
      const listW = this.clampListW(this.listW);
      const listWidth = wide && Boolean(activeStageMirror) ? listW : (this.width ?? Infinity);
      const actionsH = ACTIONS_H + (android && listWidth < ACTIONS_WRAP ? ACTIONS_LINE : 0);
      const linkRow = h_flex().h(26).gap(6).items_center()
        .child(div().id(`link-field-${key}`).flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).when(Boolean(link), el => el.child(Input.new(link).h_full().w_full().text_size(12).text_color(t.foreground))))
        .child(ghost(`link-${key}`, "Open", (cx) => { const url = link?.value().trim(); if (url) runAct("link", linkCommand(d, url))(cx); }, { busy: busy("link") }));

      return v_flex().id(`row-${key}`).mx(6).rounded(7).overflow_hidden().border_1()
        .border_color(isStaged ? t.accent : open ? t.border : t.background)
        .bg(isStaged ? t.selected : open ? t.raised : t.background)
        .child(h_flex().id(`head-${key}`).h(44).px(8).gap(10).items_center()
          .when(!isStaged && ready, el => el.cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (wanted) { this.stageKey = key; if (this.open === key) this.open = null; }
              else this.open = open ? null : key;
              cx.notify();
            }))
          .when(isStaged, el => el.child(div().size(12).flex().flex_none().items_center().justify_center()
            .child(div().size(6).rounded(3).bg(t.accent))))
          .when(!isStaged, el => el.child(svg(open ? CHEVRON.open : CHEVRON.closed).size(12).flex_none().text_color(ready && !wanted ? t.dim : t.background)))
          .child(svg(ICON).size(18).flex_none().text_color(ready ? t.foreground : t.dim))
          .child(v_flex().flex_1().min_w(0)
            .child(div().truncate().text_size(13).text_color(ready ? t.foreground : t.muted).child(deviceName(d)))
            .child(div().truncate().text_size(11.5).text_color(note ? t.blocked ?? t.dim : t.dim).child(note ?? `${deviceKind(d)} · ${d.serial}`)))
          .when(Boolean(mirrorButton), el => el.child(div().id(`stop-${key}`).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(mirrorButton))))
        .child(motion(v_flex().id(`actions-${key}`).px(10).gap(6).overflow_hidden().h(open ? actionsH : 0).opacity(open ? 1 : 0), "height", 180)
          .when(open, el => el.pt(2).child(actions).child(linkRow)));
    };

    const group = (m) => {
      const label = m.name ?? "This computer";
      const why = m.error ? `Unreachable: ${m.error}` : m.adb === "missing" && !m.devices.length ? "adb not found" : m.kind === "via" ? "No mirror (reached through a command)" : null;
      const list = [...m.devices].sort((a, b) => Number(isReady(b)) - Number(isReady(a)) || deviceName(a).localeCompare(deviceName(b)));
      return v_flex().id(`machine-${label}`).gap(2).pb(6)
        .child(h_flex().h(24).px(14).gap(8).items_center()
          .child(div().text_size(11).font_bold().text_color(t.muted).child(label.toUpperCase()))
          .when(Boolean(why), el => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(why))))
        .children(list.map(d => row(m, d)))
        .when(!list.length && !why, el => el.child(div().px(14).py(4).text_size(12).text_color(t.dim).child("No devices")));
    };

    const empty = !state ? "Looking for devices…" : count === 0 && machines.every(m => !m.devices.length)
      ? "Start an emulator or simulator, or plug in a device with USB debugging on. Needs adb (Android) or Xcode (iOS)." : null;
    const segment = (value, label) => div().id(`scope-${value}`).h(22).px(8).flex().items_center().rounded(4).text_size(11.5)
      .bg(this.scope === value ? t.selected : t.background).text_color(this.scope === value ? t.foreground : t.muted)
      .when(this.scope !== value, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.scope = value; cx.notify(); }))
      .child(label);
    const stage = renderStage();
    const showList = !stage || this.listOpen;
    const twoCol = wide && Boolean(stage) && showList;
    const listW = this.clampListW(this.listW);
    const listH = this.clampListH(this.listH);
    const listEl = v_flex().id("devices-list").min_h(0).pt(6).overflow_y_scrollbar()
      .when(twoCol, el => el.w(listW).flex_none().h_full())
      .when(!twoCol && Boolean(stage), el => el.h(listH).flex_none().w_full())
      .when(!twoCol && !stage, el => el.flex_1())
      .when(Boolean(empty), el => el.child(div().px(16).py(12).text_size(12.5).text_color(t.dim).child(empty)))
      .when(!empty, el => el.children(machines.map(group)));

    const listSash = Boolean(stage) && showList
      ? twoCol
        ? div().id("devices-list-sash").w(LIST_SASH).h_full().flex_none().cursor_col_resize().hover(s => s.bg(t.border))
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.listDrag = { axis: "x", start: e.position.x, orig: listW }; cx.notify(); })
        : div().id("devices-list-sash").h(LIST_SASH).w_full().flex_none().cursor_row_resize().hover(s => s.bg(t.border))
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.listDrag = { axis: "y", start: e.position.y, orig: listH }; cx.notify(); })
      : null;

    const card = v_flex().id("devices").flex_1().min_w(0).h_full().min_h(0).overflow_hidden().bg(t.background)
      .when(!isTab, el => el.rounded(10).border_1().border_color(t.border))
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Devices"))
        .when(count > 0, el => el.child(div().px(6).rounded(8).bg(t.raised).text_size(11).text_color(t.muted).child(String(count))))
        .child(div().flex_1())
        .when(!isTab, el => el.child(ghost("devices-open-tab", "Open in Tab", () => this.openInTab(), { tip: "Open Devices in a main tab" })))
        .when(Boolean(stage), el => el.child(ghost("devices-toggle-list", this.listOpen ? "Hide list" : "Show list",
          (cx) => { this.listOpen = !this.listOpen; cx.notify(); },
          { tip: this.listOpen ? "Hide device list" : "Show device list" })))
        .child(h_flex().p(2).gap(2).rounded(6).border_1().border_color(t.border).child(segment("active", active ? active : "This computer")).child(segment("all", "All")))
        .child(div().id("devices-refresh").size(24).flex().items_center().justify_center().rounded(5).text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Look again").on_click(() => setShared(KICK, Date.now())).child("↻")))
      .when(twoCol, el => el.child(h_flex().id("devices-body").flex_1().min_h(0).child(stage).child(listSash).child(listEl)))
      .when(!twoCol, el => el.when(Boolean(stage), s => s.child(stage)).when(Boolean(listSash), s => s.child(listSash)).when(showList, s => s.child(listEl)));

    const left = !isTab && ["panel", "image-panel"].some(id => isNodeShown(tree, id));
    return h_flex().id("device-column").size_full().min_h(0)
      .on_size_change((s, cx) => {
        if (Math.abs((this.width ?? 0) - s.width) >= 1 || Math.abs((this.height ?? 0) - s.height) >= 1) {
          this.width = s.width;
          this.height = s.height;
          cx.notify();
        }
      })
      .when(Boolean(this.down), el => el.on_mouse_up("left", (e, cx) => {
        const down = this.down;
        this.down = null;
        if (!down) return;
        const pt = this.pointerToDevice({ position: e?.position }, down.dw, down.dh, down.fit) ?? { x: down.deviceX, y: down.deviceY };
        if (down.ctrlReady) this.sendControl(down.dirKey, { type: "touch", action: "up", x: pt.x, y: pt.y }, cx);
      }))
      .when(Boolean(this.listDrag), el => el
        .on_mouse_move((e, cx) => {
          const drag = this.listDrag;
          if (!drag) return;
          if (drag.axis === "x") this.listW = this.clampListW(drag.orig + (drag.start - e.position.x));
          else this.listH = this.clampListH(drag.orig + (drag.start - e.position.y));
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => {
          this.listDrag = null;
          setShared(LIST_SIZE, { w: this.listW, h: this.listH });
          cx.notify();
        }))
      .when(left, el => el.child(div().id("device-sash").w(6).h_full().flex_none().cursor_col_resize()
        .hover(s => s.bg(t.border))
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "vscode-tabs", kind: "window", frame: "none", at: { x: 0, y: 0 }, width: 1, height: 1, props: { sideResize: { x: e.position.x, column: COLUMN } } });
        })))
      .child(card);
  }
}
