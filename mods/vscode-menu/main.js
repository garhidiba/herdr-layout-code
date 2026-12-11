// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, terminals, spaces, panes, exec, shared, setShared } from "herdr";
// Herdr starts with PATH=/usr/bin:/bin, so Homebrew/user tools (node, code, codex, trash) are looked up here too.
const userExec = (cmd, args, opts) => exec("sh", ["-c", 'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; exec "$0" "$@"', cmd, ...args], opts);

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

// vscode-tabs' move.js MOVE_REQUEST: the tab bar moves a pane between tabs ({ terminal | pane, into, place, name?, at }).
const MOVE = "vscode-tabs.move";
// "Move into tab…": the "move" rows below (Menu.list shows them in place), for a terminal or movable mod pane
// (`{ terminal }` or `{ pane }`) now in tab `from`, when its space has another tab.
function moveInto(source, from) {
  const space = spaces().find((s) => s.tabs.some((c) => c.id === from));
  return space && space.tabs.length > 1 ? [["Move into tab…", "move.list", { ...source, from, space: space.id }]] : [];
}

// A pane as a menu names it: an editor's file (its title "● a.ts — vsedit"), else its title or program.
const paneTitle = (x) => /^(?:● )?(.+?) — vsedit/.exec(x.title ?? "")?.[1] ?? (x.title || x.program?.name || "pane");

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      const pane = panes().find((x) => x.pane === tg.pane), cwd = pane?.cwd;
      return [
        ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
        ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
        ["Zoom", "pane.zoom", { pane: tg.pane }],
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        // Any terminal (or Devices/Viewer mod pane) can join another tab (vscode-tabs' move.js); one sharing its tab
        // can get a tab of its own again. Sub-agents go back under their parent instead.
        ...(term && !parent ? moveInto({ terminal: term.address }, pane?.tab)
          : (pane?.mod === "vscode-device" || pane?.mod === "vscode-viewer") ? moveInto({ pane: pane.pane }, pane.tab) : []),
        ...(((term && !parent) || pane?.mod === "vscode-device" || pane?.mod === "vscode-viewer") && panes().filter((x) => x.tab === pane?.tab).length > 1
          ? [["Move to new tab", MOVE, { ...(term ? { terminal: term.address } : { pane: pane.pane }), into: null, place: "tab" }]]
          : []),
        ...(cwd && !String(tg.pane).includes("/") ? [["Open in VS Code", "vscode.open", { folder: cwd }], ["Open in Finder", "finder.open", { folder: cwd }]] : []),
        ["Close pane", "pane.close", { pane: tg.pane }],
      ];
    }
    case "tab": {
      // A tab of one terminal can join another tab as a pane (several panes would lose their layout); a tab of several
      // (moved together) can give each its own tab again. vscode-tabs sizes the popup for these rows.
      const mine = panes().filter((x) => x.tab === tg.id);
      const singleMove = mine.length === 1
        ? (mine[0].terminal ? { terminal: mine[0].terminal } : mine[0].mod === "vscode-device" ? { pane: mine[0].pane } : null)
        : null;
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        ...(singleMove ? moveInto(singleMove, tg.id) : []),
        ...(mine.length > 1 ? mine.map((x) => [`Move ${paneTitle(x)} to new tab`, MOVE, { ...(x.terminal ? { terminal: x.terminal } : { pane: x.pane }), into: null, place: "tab" }]) : []),
        ["Close", "tab.close", { id: tg.id }],
      ];
    }
    // The tabs a terminal or mod pane can join (vscode-tabs' move.js): right of, then below, each other tab of its space.
    case "move": {
      const others = (spaces().find((s) => s.id === tg.space)?.tabs ?? []).filter((c) => c.id !== tg.from);
      const title = (c) => (c.named ? c.name : panes().find((x) => x.tab === c.id)?.title || c.name);
      const source = tg.terminal ? { terminal: tg.terminal } : { pane: tg.pane };
      const rows = (place, word) => others.map((c, i) => [`${word} ${title(c)}`, MOVE, { ...source, into: c.id, place }, place === "down" && i === 0]);
      return [...rows("right", "Right of"), ...rows("down", "Below")];
    }
    case "space":
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        ["Close", "space.close", { id: tg.id }],
      ];
    // A space vscode-spaces keeps after its last tab closed.
    case "kept":
      return [
        ["Open", "vscode-spaces.open", { id: tg.id }],
        ["Remove from list", "vscode-spaces.forget", { id: tg.id }],
      ];
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command) {
  const name = command.endsWith(".close") || command.endsWith(".forget") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" || command === MOVE || command === "move.list" ? "panel-right" : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.git = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    const space = p?.tab === "space" && spaces().find((s) => s.id === p.target?.id);
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  // "Move into tab…" swaps this menu's rows for the tabs to move into, in place (a popup opened from a popup didn't show).
  list() {
    return items(this.moving ? { tab: "move", target: this.moving } : props(), this.git);
  }

  choose(i, cx) {
    const it = this.list()[i];
    if (!it) return;
    if (it[1] === "move.list") { this.moving = it[2]; this.at = 0; return cx.notify(); }
    closeOverlay(props()?.overlay);
    if (it[1] === "worktree") openOverlay({ mod: "worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: it[2] });
    else if (it[1] === "vscode.open") userExec("code", [it[2].folder]).catch(() => {});
    else if (it[1] === "finder.open") exec("open", [it[2].folder]).catch(() => {});
    else if (it[1] === MOVE) setShared(MOVE, { ...it[2], at: Date.now() });
    // vscode-spaces reads these (its rows' state is its own).
    else if (it[1].startsWith("vscode-spaces.")) setShared("vscode-spaces.ask", { action: it[1].slice(14), id: it[2].id, at: Date.now() });
    else {
      // Closed on purpose: vscode-spaces forgets it instead of keeping a gray "closed" row.
      if (it[1] === "space.close") {
        const now = Date.now();
        const closing = Object.fromEntries(Object.entries(shared("vscode-spaces.closing") ?? {}).filter(([, at]) => now - at < 60000));
        setShared("vscode-spaces.closing", { ...closing, [it[2].id]: now });
      }
      run(it[1], it[2]);
    }
  }

  render(cx) {
    const t = theme();
    const list = this.list();
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .max_h(480) // a popup gives its content no height: a full-height scroll area would be 0 tall
      .overflow_y_scrollbar()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      .children(
        list.map((it, i) =>
          v_flex()
            .when(i > 0 && (it[3] === true || it[1].endsWith(".close") || it[1] === "app.help" || (it[1] === "app.theme" && list[i - 1][1] !== "app.theme")), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
