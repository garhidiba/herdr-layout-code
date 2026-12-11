// Devices (layouts/vscode.json): Android devices and emulators (adb) and booted iOS simulators, on this computer and on
// the machines Herdr reaches, as a column right of the side panel (the `device-panel` block, the tab bar's Devices
// button). The screen itself is never drawn here: Mirror opens scrcpy's own window (Android; another machine's device
// through an ssh tunnel, remote.js) or the Simulator app (iOS, this Mac); the column lists, drives (keys, rotate,
// screenshots into the Image Viewer, a log tab, deep links) and starts / stops mirrors.
// Two copies: the floating `device-watch` block (props { watch: true }, always loaded, draws nothing) runs the
// background pass (watch.js); the column draws from what it shares.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, hc, run, notify, shared, setShared, spaces, layout, theme, props, openOverlay, readTextFile, appHome,
  nextCommand, checking, window } from "herdr";
import { createWatcher, stopMirror, STATE, MIRRORS, FOCUS, KICK, COLUMN, PASS_MS } from "./watch.js";
import { deviceKey, deviceName, deviceKind, stateNote, isReady } from "./devices.js";
import { mirrorReach } from "./remote.js";
import { keyCommand, rotateCommand, screenshotCommand, shotName, linkCommand, logArgv, simulatorCommand, REDUCE_MOTION } from "./actions.js";

const ICON = "mods/vscode-device/device.svg", CHEVRON = { open: "mods/vscode-device/chevron-down.svg", closed: "mods/vscode-device/chevron.svg" };
// vscode-viewer's image.js IMAGE_OPEN: { file, on, at } shows that picture in the Image Viewer column.
const IMAGE_OPEN = "vscode-viewer.image-open";
// The row's actions, open under it (px): the keys row, the link row, padding.
const ACTIONS_H = 78;
// Android's six action buttons wrap onto a second line below this column width (px); the card grows by one line.
const ACTIONS_WRAP = 410, ACTIONS_LINE = 28;
const findNode = (n, id) => n?.id === id ? n : (n?.children ?? []).map(c => findNode(c, id)).find(Boolean) ?? null;
const activeMachine = () => spaces().find(s => s.active)?.machine ?? null;
const columnShown = () => findNode(layout(), COLUMN)?.hidden === false;

// The floating copy: the background pass, the mod commands, the cleanup.
class Watch {
  constructor(cx) {
    this.kick = shared(KICK);
    if (checking()) return;
    this.watcher = createWatcher({ exec, hc, run, notify, shared, setShared,
      readSettings: () => readTextFile(`${appHome()}/vscode-settings.json`) });
    cx.spawn(async (cx) => {
      for (;;) {
        await this.watcher.pass(activeMachine(), columnShown());
        await cx.sleep(window()?.visible === false ? PASS_MS * 4 : PASS_MS);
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
    if (props()?.watch) return void (this.watch = new Watch(cx));
    this.open = null;     // the device key whose actions show
    this.busy = new Set(); // "<key> <action>" running
    this.scope = "active"; // "active": the active space's machine | "all": every machine
    // The open row's deep link field: one InputState (Herdr refuses creating one during render), aimed at the open device.
    this.linkTo = null; // (url, cx) => void for the open row
    this.link = InputState.new({ placeholder: "Deep link or URL (myapp://path)" });
    this.link.on("submit", (_e, cx) => { const url = this.link.value().trim(); if (url) this.linkTo?.(url, cx); });
    this.focusAt = shared(FOCUS)?.at ?? null;
    this.reduce = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      const r = await exec(...REDUCE_MOTION).catch(() => null);
      this.reduce = r?.stdout?.trim() === "1";
      cx.notify();
    });
  }

  close() { return this.watch?.close(); }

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
    const active = activeMachine();
    const focus = shared(FOCUS);
    if (focus?.at && focus.at !== this.focusAt) { this.focusAt = focus.at; this.open = focus.key; }
    const machines = (state?.machines ?? []).filter(m => this.scope === "all" ? m.state === "connected" : m.name === active);
    const count = machines.reduce((n, m) => n + m.devices.filter(isReady).length, 0);
    const motion = (el, prop, ms) => this.reduce ? el : el.transition(prop, { duration: ms, easing: "ease-out" });

    const ghost = (id, label, onClick, { disabled = false, tip = null, busy = false } = {}) =>
      div().id(id).h(24).px(8).flex().flex_none().items_center().rounded(5).text_size(12)
        .text_color(disabled ? t.dim : t.foreground).border_1().border_color(t.border)
        .when(!disabled && !busy, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)))
        .when(busy && !this.reduce, el => el.loop("opacity", { from: 0.45, to: 1, period: 900 }))
        .when(Boolean(tip), el => el.tooltip(tip)).accessibility_label(label).child(label);

    const row = (m, d) => {
      const machine = m.name, key = deviceKey(machine, d.serial), open = this.open === key, ready = isReady(d);
      const wanted = mirrors.find(w => w.machine === machine && w.serial === d.serial);
      const reach = mirrorReach(machine, { via: m.kind === "via", state: m.state, target: m.target }, state?.scrcpy ?? null, d.platform);
      const note = stateNote(d), android = d.platform === "android";
      const busy = (a) => this.busy.has(`${key} ${a}`);
      const runAct = (a, command) => (cx) => this.act(key, a, cx, () => this.runOn(machine, command));
      // Mirror ↔ Starting… ↔ Stop: one button whose fill and label follow the mirror (iOS: Show, the Simulator app).
      const mirrorButton = !ready ? null : d.platform === "ios"
        ? ghost(`show-${key}`, "Show", (cx) => this.act(key, "show", cx, () => this.runOn(null, simulatorCommand(d.serial))),
          { disabled: !reach.ok, tip: reach.why ?? "Show it in the Simulator app" })
        : motion(div().id(`mirror-${key}`).w(72).h(24).flex().flex_none().items_center().justify_center().rounded(5).text_size(12), "opacity", 160)
          .when(Boolean(wanted), el => el.bg(t.selected).text_color(t.foreground).border_1().border_color(t.accent).cursor_pointer()
            .hover(s => s.bg(t.hover)).tooltip(wanted.started ? "Stop the mirror" : "Starting scrcpy…")
            .on_click((_e, cx) => { stopMirror({ shared, setShared, hc }, machine, d.serial); cx.notify(); })
            .when(!wanted.started && !this.reduce, el => el.loop("opacity", { from: 0.55, to: 1, period: 1100 })))
          .when(!wanted && reach.ok, el => el.bg(t.accent).text_color(t.accent_foreground ?? t.background).cursor_pointer()
            .hover(s => s.opacity(0.9)).tooltip("Open its screen in a scrcpy window")
            .on_click((_e, cx) => {
              setShared(MIRRORS, [...(shared(MIRRORS) ?? []), { machine, serial: d.serial, title: `${deviceName(d)} (${machine ?? "this computer"})`, started: 0, tries: 0 }]);
              setShared(KICK, Date.now());
              cx.notify();
            }))
          .when(!wanted && !reach.ok, el => el.text_color(t.dim).border_1().border_color(t.border).tooltip(reach.why))
          .child(wanted ? (wanted.started ? "Stop" : "Starting…") : "Mirror");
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
      const actionsH = ACTIONS_H + (android && (this.width ?? Infinity) < ACTIONS_WRAP ? ACTIONS_LINE : 0);
      const linkRow = h_flex().h(26).gap(6).items_center()
        .child(div().id(`link-field-${key}`).flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(5).bg(t.background).border_1().border_color(t.border)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).when(Boolean(link), el => el.child(Input.new(link).h_full().w_full().text_size(12).text_color(t.foreground))))
        .child(ghost(`link-${key}`, "Open", (cx) => { const url = link?.value().trim(); if (url) runAct("link", linkCommand(d, url))(cx); }, { busy: busy("link") }));
      // The row and its actions are one card: opening grows it in place (height), closing shrinks it back.
      return v_flex().id(`row-${key}`).mx(6).rounded(7).overflow_hidden().border_1().border_color(open ? t.border : t.background)
        .bg(open ? t.raised : t.background)
        .child(h_flex().id(`head-${key}`).h(44).px(8).gap(10).items_center().cursor_pointer().hover(s => s.bg(t.hover))
          .when(ready, el => el.on_click((_e, cx) => { this.open = open ? null : key; cx.notify(); }))
          .child(svg(open ? CHEVRON.open : CHEVRON.closed).size(12).flex_none().text_color(ready ? t.dim : t.background))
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
    const card = v_flex().id("devices").flex_1().min_w(0).h_full().min_h(0).rounded(10).overflow_hidden().bg(t.background)
      .border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(36).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Devices"))
        .when(count > 0, el => el.child(div().px(6).rounded(8).bg(t.raised).text_size(11).text_color(t.muted).child(String(count))))
        .child(div().flex_1())
        .child(h_flex().p(2).gap(2).rounded(6).border_1().border_color(t.border).child(segment("active", active ? active : "This computer")).child(segment("all", "All")))
        .child(div().id("devices-refresh").size(24).flex().items_center().justify_center().rounded(5).text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Look again").on_click(() => setShared(KICK, Date.now())).child("↻")))
      .child(v_flex().id("devices-list").flex_1().min_h(0).pt(6).overflow_y_scrollbar()
        .when(Boolean(empty), el => el.child(div().px(16).py(12).text_size(12.5).text_color(t.dim).child(empty)))
        .when(!empty, el => el.children(machines.map(group))));
    // The left half of the sash to the card beside it (the side panel or the Image Viewer, which draw the other half;
    // vscode-tabs side.js): dragging it resizes this column.
    const left = ["panel", "image-panel"].some(id => findNode(tree, id)?.hidden === false);
    return h_flex().id("device-column").size_full().min_h(0)
      .on_size_change((s, cx) => { if (Math.abs((this.width ?? 0) - s.width) >= 1) { this.width = s.width; cx.notify(); } })
      .when(left, el => el.child(div().id("device-sash").w(4).h_full().flex_none().cursor_col_resize()
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "vscode-tabs", kind: "window", frame: "none", at: { x: 0, y: 0 }, width: 1, height: 1, props: { sideResize: { x: e.position.x, column: COLUMN } } });
        })))
      .child(card);
  }
}
