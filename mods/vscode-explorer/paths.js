// Pure rules for the Explorer: where a file opens, path text, names for new/pasted entries, the context menu's items.

// What the viewer previews: images, videos and CSV/TSV as a sheet (vscode-viewer main.js: IMAGES, VIDEOS, CSV).
// Everything else opens in the editor, as in VS Code: it reads the file's first bytes and shows text (any name or
// extension, dotfiles and files without one too) or, with NUL bytes, the hex viewer.
const PREVIEW_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|svg|tiff?|mp4|m4v|mov|webm|mkv|avi|csv|tsv)$/i;
const MARKDOWN_EXT = /\.(md|markdown|mdx|mkd)$/i;
// What vscode-viewer's image panel shows (its preview.js IMAGES).
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|svg|tiff?)$/i;
// The editor launcher: the Rust editor when vscode-settings.json picks it (and it is built), else vsedit.cjs.
export const EDITOR = "mods/vscode-viewer/editor/vsedit.sh";

export const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
// A Windows machine's path (C:\…, C:/…, \\server\…): vscode-viewer's save.js isWindowsPath.
export const isWindowsPath = (p) => /^([A-Za-z]:[\\/]|\\\\|\/\/)/.test(p);
export const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";

// Whether a file opens in the terminal editor (else the viewer): all but images, videos and CSV/TSV, or when asked.
export const wantsEditor = (file, how = "auto") => how === "editor" || (how === "auto" && !PREVIEW_EXT.test(baseName(file)));
export const isMarkdown = (file) => MARKDOWN_EXT.test(baseName(file));
export const isImage = (file) => IMAGE_EXT.test(baseName(file));

// tab.new args: the terminal editor (started in `folder`, default the file's own), or the vscode-viewer tab
// (images, videos, Open Preview, or when asked). Every way of opening a file goes through here, the remote ones too:
// a remote file takes the editor only with `remote` ({launcher, args}, remote.js: the bundle installed on that machine;
// the tab is in the remote space, so it runs there), else the viewer, which offers the install when `remote` is
// { install: true } (not installed there yet).
export function openArgs(file, { on = null, appHome, how = "auto", folder = parentOf(file), remote = null }) {
  const name = baseName(file);
  if (!wantsEditor(file, how) || (on && !remote?.launcher)) return { name, mod: "vscode-viewer", props: { file, on, ...(remote?.install ? { install: true } : {}) } };
  // exec: the editor replaces the tab's shell, so the tab closes when it exits (see vsedit's --close-on-exit)
  if (on) return { name, folder, argv: [...launcherArgv(remote.launcher), file, "--close-on-exit", ...remote.args] };
  return { name, folder, argv: ["exec", "sh", `${appHome}/${EDITOR}`, file, "--close-on-exit"] };
}

// The argv starting an editor launcher: vsedit.sh from sh (`exec`: it replaces Herdr's shell), a Windows machine's
// vsedit.ps1 (remote.js) from PowerShell, which reads its arguments itself.
export const launcherArgv = (launcher) => (/\.ps1$/.test(launcher)
  ? ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher]
  : ["exec", "sh", launcher]);

// The label a warm editor (warm.js: started with no file, handed one later) gets with the file it shows.
export const FILE_LABEL = "vscode.file";

// The file an editor tab shows: the argument after the launcher (EDITOR, or remote.js's copy: vsedit.sh or vsedit.ps1) in
// its terminal's argv, however Herdr wrapped it, or a warm editor's FILE_LABEL in its `labels`; null for any other
// program (a warm editor still waiting too: `--warm` follows the launcher).
export function editorFileOf(argv, labels) {
  if (typeof labels?.[FILE_LABEL] === "string" && labels[FILE_LABEL]) return labels[FILE_LABEL];
  const i = Array.isArray(argv) ? argv.findIndex(a => /(^|[\\/])vsedit\.(sh|ps1)$/.test(a)) : -1;
  const file = i >= 0 ? argv[i + 1] : null;
  return typeof file === "string" && file && !file.startsWith("-") ? file : null;
}

// Whether a pane's title is an editor's (vsedit's OSC 2: "a.ts — vsedit", "● a.ts — vsedit" while unsaved, then
// " (closing)"; vscode-tabs' editorTitleState). It names the file but not its folder: a pane tells an editor apart
// without its terminal's argv, which Herdr's rows for another machine's terminals may lack.
export const isEditorTitle = (title) => /^(● )?.+ — vsedit( \(closing\))?$/.test(title ?? "");

// Whether a terminal (or its pane title) is a vsedit editor, warm or open: excluded from resolving a space's project root.
export const isEditorTerminal = (term, title) =>
  editorFileOf(term?.argv, term?.labels) !== null
  || Boolean(term?.labels?.["vscode.warm"])
  || (Array.isArray(term?.argv) && term.argv.some(a => /(^|[\\/])vsedit\.(sh|ps1)$/.test(a)))
  || isEditorTitle(title);

// The shared key holding remote editors' { [address]: { argv, labels } } (details.js, from `hc get`), and
// terminals() rows with them filled in where a row has no argv: every editorFileOf caller reads rows through this.
export const DETAILS = "vscode-explorer.terminal-details";
export const withDetails = (terminals, details) =>
  terminals.map(t => (Array.isArray(t.argv) || !details?.[t.address] ? t : { ...t, ...details[t.address] }));

// A path with repeated slashes, `.` and `..` resolved, so two spellings of one file compare equal.
export function normalPath(p) {
  const out = [];
  for (const part of String(p ?? "").split("/")) {
    if (part === "..") { if (out.length && out[out.length - 1] !== "") out.pop(); }
    else if (part !== "." && (part || !out.length)) out.push(part);
  }
  return out.join("/") || "/";
}

// The tab of `space` (a spaces() row) whose editor shows `file` on machine `on` (null: this computer), as VS Code
// goes to a file's open editor instead of opening it again; null when none. `panes` and `terminals` are Herdr's.
// editorPaneOf: the editor's panes() row itself (it may share its tab with other panes: vscode-tabs' move.js).
export function editorPaneOf(file, on, space, panes, terminals) {
  const tabs = new Set((space?.tabs ?? []).map(t => t.id)), want = normalPath(file);
  const term = new Map(terminals.map(t => [t.address, t]));
  const machine = (address) => (address.includes("/") ? address.split("/")[0] : null);
  const shows = (address) => { const f = editorFileOf(term.get(address)?.argv, term.get(address)?.labels); return f !== null && normalPath(f) === want; };
  return panes.find(p => p.terminal && tabs.has(p.tab) && machine(p.terminal) === (on ?? null) && shows(p.terminal)) ?? null;
}
export const editorTabOf = (...args) => editorPaneOf(...args)?.tab ?? null;
// The vscode-viewer pane of `space` showing `file` on machine `on`, as editorPaneOf finds an editor: panes() has no mod
// props, so the file is the one `viewers` (vscode-viewer's { [pane]: { file, on } }) or `focusedViewer` records for it.
export function viewerPaneOf(file, on, space, panes, viewers = {}, focusedViewer = null) {
  const tabs = new Set((space?.tabs ?? []).map(t => t.id)), want = normalPath(file);
  const shows = (pane) => {
    const v = viewers?.[pane] ?? (focusedViewer?.pane === pane ? focusedViewer : null);
    return typeof v?.file === "string" && normalPath(v.file) === want && (v.on ?? null) === (on ?? null);
  };
  return panes.find(p => p.mod === "vscode-viewer" && tabs.has(p.tab) && shows(p.pane)) ?? null;
}

// vscode-settings.json's keys (comments and trailing commas allowed, as vscode-settings' loose()); {} when unreadable.
export function settingsOf(text) {
  try {
    return JSON.parse(String(text ?? "").replace(/^﻿/, "").replace(/("(?:[^"\\]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) => str ?? "").replace(/,(\s*[}\]])/g, "$1")) ?? {};
  } catch { return {}; }
}

// VS Code's explorer.autoReveal in vscode-settings.json: on unless it is false.
export const autoRevealOf = (text) => settingsOf(text)["explorer.autoReveal"] !== false;

// Where the tree reveals `file`: its path below `root` and the folders to open above it, outermost first; null for a
// file outside the root (or the root itself), which leaves the tree as it is.
export function revealPath(root, file) {
  if (!root || !file) return null;
  const base = root.endsWith("/") ? root : `${root}/`;
  if (!file.startsWith(base) || file.length === base.length) return null;
  const path = file.slice(base.length), parts = path.split("/");
  return { path, folders: parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/")) };
}

export const relativeTo = (root, abs) => (abs === root ? "." : abs.startsWith(root + "/") ? abs.slice(root.length + 1) : abs);

// True when `target` is `dir` itself or below it (a folder can't be pasted into itself).
export const within = (target, dir) => target === dir || target.startsWith(dir + "/");

const splitExt = (name, dir) => { const dot = dir ? -1 : name.lastIndexOf("."); return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""]; };
// Finder-style names for a copy: "a.txt" -> "a copy.txt", "a copy 2.txt"...; folders and dotfiles keep the whole name.
export function copyName(name, n, dir = false) {
  const [stem, ext] = splitExt(name, dir);
  return `${stem} copy${n > 1 ? ` ${n}` : ""}${ext}`;
}
// A download's n-th name when its name is taken in ~/Downloads: "a (1).txt", a folder "a (1)".
export function downloadName(name, n, dir = false) {
  const [stem, ext] = splitExt(name, dir);
  return `${stem} (${n})${ext}`;
}

// Whether a Download… request { path, dir, on, at } is this tree's to run: for its machine, not yet run (`doneAt`), and
// under 5s old (shared values outlive a restart).
export const downloadAsked = (ask, doneAt, on, now) => Boolean(ask?.path || ask?.items?.length) && ask.at !== doneAt && now - ask.at <= 5000 && (ask.on ?? null) === on;

// First free name in a folder: the name itself, else its copy names (`nameOf`). `exists(name)` may be async.
export async function freeName(name, exists, dir = false, nameOf = copyName) {
  if (!(await exists(name))) return name;
  for (let n = 1; n < 1000; n++) { const c = nameOf(name, n, dir); if (!(await exists(c))) return c; }
  throw new Error(`No free name for ${name}`);
}

export const deleteTitle = (path, count = 1) => count > 1
  ? `Are you sure you want to delete the following ${count} items?`
  : `Are you sure you want to delete '${baseName(path)}'?`;

export function topLevelItems(items) {
  const dirs = items.filter(x => x.dir);
  return items.filter(x => !dirs.some(d => x.path !== d.path && within(x.path, d.path)));
}
// The height `text` adds past its first `lines` lines when it wraps at about `perLine` characters, `lineH` px a line: a
// dialog's size is fixed when it opens, so a long file name in it is measured up front.
export const extraLines = (text, perLine, lineH, lines = 1) => Math.max(0, Math.ceil(text.length / perLine) - lines) * lineH;

// Why a new name can't be used, or null.
export function nameProblem(name, taken) {
  if (!name.trim()) return "A file or folder name must be provided.";
  if (name.includes("/") || name.includes("\0")) return "The name can't contain a slash.";
  if (name === "." || name === "..") return `${name} is not a valid name.`;
  if (taken) return `A file or folder ${name} already exists at this location. Please choose a different name.`;
  return null;
}

// Context menu rows: [label, action, hint] or "-" for a separator. A remote entry has the same items but Reveal in
// Finder: Finder only sees this computer, and Copy Path already gives the remote path. Markdown adds Open Preview.
// Download… only for another machine's entry: a file, or a folder on a Unix machine (it comes as a tar).
export function menuItems({ dir, remote, canPaste, markdown = false, image = false, windows = false, count = 1, hasDir = false }) {
  if (count > 1) {
    const groups = [
      ...(hasDir ? [] : [[["Open", "open"], ["Open to the Side", "openSide", "⌘↵"]]]),
      ...(remote && !(hasDir && windows) ? [[["Download…", "download"]]] : []),
      [["Cut", "cut", "⌘X"], ["Copy", "copy", "⌘C"]],
      [["Copy Path", "copyPath", "⌥⌘C"], ["Copy Relative Path", "copyRelative", "⇧⌥⌘C"]],
      [["Delete", "delete", "⌘⌫"]],
    ];
    return groups.flatMap((g, i) => (i ? ["-", ...g] : g));
  }
  const groups = [
    dir ? [["New File…", "newFile"], ["New Folder…", "newFolder"]]
      : [["Open", "open"], ["Open to the Side", "openSide", "⌘↵"], ...(markdown ? [["Open Preview", "preview"]] : []),
        ...(image ? [["Open in Image Panel", "imagePanel"]] : []), ["Open With…", "openWith"]],
    [...(remote ? [] : [["Reveal in Finder", "reveal", "⌥⌘R"]]), ["Open in Integrated Terminal", "terminal"], ...(dir ? [["Add as Space", "space"]] : []),
      ...(remote && !(dir && windows) ? [["Download…", "download"]] : [])],
    [["Cut", "cut", "⌘X"], ["Copy", "copy", "⌘C"], ...(canPaste ? [["Paste", "paste", "⌘V"]] : [])],
    [["Copy Path", "copyPath", "⌥⌘C"], ["Copy Relative Path", "copyRelative", "⇧⌥⌘C"]],
    [["Rename…", "rename", "↵"], ["Delete", "delete", "⌘⌫"]],
  ];
  return groups.flatMap((g, i) => (i ? ["-", ...g] : g));
}

// Add as Space for `folder` on machine `on` (null: this computer): the space already there (spaces() rows on that machine
// made in that folder, or whose first terminal is in it, as vscode-spaces places a space) is selected, else space.new
// makes one there, named after the folder, in that machine's group.
export function spaceCommand(folder, on, spaces, panes) {
  const want = normalPath(folder);
  const at = (s) => {
    const tabs = new Set((s.tabs ?? []).map(t => t.id));
    const cwd = panes.find(p => tabs.has(p.tab) && p.cwd)?.cwd;
    return [s.folder, cwd].some(f => f && normalPath(f) === want);
  };
  const space = spaces.find(s => (s.machine || null) === (on || null) && at(s));
  return space ? ["space.select", { id: space.id }] : ["space.new", { name: baseName(want) || want, folder: want, machine: on ?? "" }];
}

// Open With. A remote file's terminal editor runs on its machine (remote.js; the viewer until it is installed there):
// a remote space's tabs hold only that machine's terminals. System Default is an app on this computer.
export const openWith = (remote) => remote
  ? [["VS Code Editor (terminal)", "editor"], ["Herdr Editor (viewer)", "viewer"], ["Open in VS Code", "code"]]
  : [["VS Code Editor (terminal)", "editor"], ["Herdr Editor (viewer)", "viewer"], ["Open in VS Code", "code"], ["System Default", "system"]];

// `code` arguments opening a remote path through VS Code's Remote-SSH, from the machine's `hc machine ls` row; null
// when the machine isn't plain ssh (a --via command) or its target has characters a URI authority can't take as is.
export function vscodeRemoteArgs(machine, path, dir) {
  const target = machine?.via ? null : machine?.target;
  if (!target || !/^[\w.@:-]+$/.test(target)) return null;
  const uri = `vscode-remote://ssh-remote+${target}${path.split("/").map(encodeURIComponent).join("/")}`;
  return [dir ? "--folder-uri" : "--file-uri", uri];
}

// Popup height for rows (26px each, 9px per separator, 10px padding).
export const menuHeight = (rows) => rows.reduce((h, r) => h + (r === "-" ? 9 : 26), 10);

// ----- the editor tab menu (vscode-tabs opens it on a tab showing a file; menu.js TabMenu) -----

// VS Code's keys for the tab menu's items on each OS ("mac" | "win" | "linux", remote.js keysOs), as it labels them.
const TAB_KEYS = {
  close: { mac: "⌘W", win: "Ctrl+F4", linux: "Ctrl+W" },
  closeOthers: { mac: "⌥⌘T" },
  closeSaved: { mac: "⌘K U", win: "Ctrl+K U", linux: "Ctrl+K U" },
  copyPath: { mac: "⌥⌘C", win: "Shift+Alt+C", linux: "Ctrl+Alt+C" },
  copyRelative: { mac: "⌥⇧⌘C", win: "Ctrl+K Ctrl+Shift+C", linux: "Ctrl+Shift+Alt+C" },
  reveal: { mac: "⌥⌘R", win: "Shift+Alt+R", linux: "Ctrl+Alt+R" },
  split: { mac: "⌘\\", win: "Ctrl+\\", linux: "Ctrl+\\" },
};
const REVEAL_LABEL = { mac: "Reveal in Finder", win: "Reveal in File Explorer", linux: "Open Containing Folder" };

// VS Code's editor tab menu, the items Herdr can do. Rows as menuItems' plus a 4th field: disabled. A remote file's
// reveal is disabled (the file manager only sees this computer), not hidden, so the menu's height never changes
// (vscode-tabs opens the popup at a fixed size, its TAB_MENU, which its test checks against this). The moves
// (vscode-tabs' move.js) are disabled the same way: Move into Tab with no other tab in the space (`lone`), Move to New
// Tab while the file has its tab to itself (`alone`).
export function tabMenuItems({ remote, os, lone = false, alone = false }) {
  const key = (id) => TAB_KEYS[id][os] ?? "";
  const groups = [
    [["Close", "close", key("close")], ["Close Others", "closeOthers", key("closeOthers")], ["Close to the Right", "closeRight"],
      ["Close Saved", "closeSaved", key("closeSaved")], ["Close All", "closeAll"]],
    [["Copy Path", "copyPath", key("copyPath")], ["Copy Relative Path", "copyRelative", key("copyRelative")]],
    [["Reopen Editor With…", "reopenWith"]],
    [[REVEAL_LABEL[os], "reveal", key("reveal"), remote], ["Reveal in Explorer View", "revealExplorer"]],
    [["Split Right", "split", key("split")]],
    [["Move into Tab…", "moveInto", "", lone], ["Move to New Tab…", "moveOut", "", alone]],
  ];
  return groups.flatMap((g, i) => (i ? ["-", ...g] : g));
}

// Move into Tab…'s rows, in place of the menu's: "Right of ‹tab›", then "Below ‹tab›", for each other tab of `space`
// (a tab's name, else its first pane's title), actions "into:<place>:<tab id>" (moveOf reads them back).
export function moveRows(space, from, panes) {
  const others = (space?.tabs ?? []).filter(c => c.id !== from);
  const title = (c) => (c.named ? c.name : panes.find(p => p.tab === c.id)?.title || c.name);
  const rows = (place, word) => others.map(c => [`${word} ${title(c)}`, `into:${place}:${c.id}`]);
  return [...rows("right", "Right of"), "-", ...rows("down", "Below")];
}
// Move to New Tab…'s rows, in place too: each pane of tab `tab` (it holds several), named as a menu names it (an
// editor's file, a viewer's file name from `viewers`, vscode-viewer's { [pane]: { file } }; else its title), actions
// "out:<pane id>".
export function outRows(tab, panes, viewers = {}) {
  const title = (p) => baseName(viewers?.[p.pane]?.file ?? "") || /^(?:● )?(.+?) — vsedit/.exec(p.title ?? "")?.[1] || p.title || p.program?.name || "pane";
  return panes.filter(p => p.tab === tab).map(p => [`Move ${title(p)} to New Tab`, `out:${p.pane}`]);
}

// The move.js request a pick of moveRows / outRows means (`panes`: Herdr's, for the picked pane's terminal), less its
// `at`; null for any other action. `source`: the menu's own pane, { terminal } or { pane } (a viewer).
export function moveOf(action, source, panes) {
  const into = /^into:(right|down):(.+)$/.exec(action ?? ""), out = /^out:(.+)$/.exec(action ?? "");
  if (into) return { ...source, into: into[2], place: into[1] };
  const p = out && panes.find(x => x.pane === out[1]);
  return p ? { ...(p.terminal ? { terminal: p.terminal } : { pane: p.pane }), into: null, place: "tab" } : null;
}

// The tabs of `space` showing files only (VS Code's editors): every pane an editor terminal or a vscode-viewer pane
// (several, once moved together: vscode-tabs' move.js). A tab with a shell or an agent in it is never one.
export const fileTabs = (space, panes, terminals) => {
  const term = new Map(terminals.map(t => [t.address, t])), tabs = new Set((space?.tabs ?? []).map(t => t.id));
  const shows = (address) => editorFileOf(term.get(address)?.argv, term.get(address)?.labels) !== null;
  const isFile = (p) => p.mod === "vscode-viewer" || Boolean(p.terminal && shows(p.terminal));
  const mine = panes.filter(p => tabs.has(p.tab));
  return new Set(mine.filter(isFile).map(p => p.tab).filter(tab => mine.every(p => p.tab !== tab || isFile(p))));
};

// tab.close args for a close item on tab `id`, in tab bar order (`tabs`: its space's; `files`: fileTabs; `dirty`: the
// tabs whose editor has unsaved changes, vscode-tabs' dirtyTabs). Close Others / to the Right / Saved / All close file
// tabs only, as VS Code closes editors: a shell or a running agent stays; Close Saved leaves the unsaved ones. When
// nothing is left in the space, the last one is confirmed: no "Close space?", vscode-spaces keeps it as a gray row, as the ×.
export function closeArgs(action, tabs, id, files, dirty = new Set()) {
  const at = tabs.findIndex(t => t.id === id);
  if (at < 0) return [];
  const isFile = (t) => files.has(t.id);
  const picked = { close: [tabs[at]], closeOthers: tabs.filter(t => t.id !== id && isFile(t)), closeRight: tabs.slice(at + 1).filter(isFile),
    closeSaved: tabs.filter(t => isFile(t) && !dirty.has(t.id)), closeAll: tabs.filter(t => t.id === id || isFile(t)) }[action] ?? [];
  return picked.map((t, i) => (picked.length === tabs.length && i === picked.length - 1 ? { id: t.id, confirmed: true } : { id: t.id }));
}

// What closes once `path` (a file, or a folder: everything below it) is deleted on machine `on` (null: this computer):
// [command, args] pairs for every pane showing it in any space, an editor terminal (editorFileOf) or a viewer pane
// (`viewers`: vscode-viewer's { [pane]: { file, on, dirty } }, plus the last focused one, `focusedViewer`). An editor
// with unsaved changes (its title's ●) stays, as VS Code keeps a deleted file's dirty editor, and so does a dirty viewer.
// A tab left with nothing else closes whole (confirmed when it is its space's last: the space stays as a gray row, as
// closeArgs); otherwise only the pane closes, so a tab holding other panes (vscode-tabs' move.js) keeps them.
export function closesForDeleted(path, on, { spaces, panes, terminals, viewers = {}, focusedViewer = null }) {
  const gone = normalPath(path), term = new Map(terminals.map(t => [t.address, t]));
  const hit = (file) => typeof file === "string" && within(normalPath(file), gone);
  const machine = (address) => (address.includes("/") ? address.split("/")[0] : null);
  const unsaved = (title) => isEditorTitle(title) && (title.startsWith("● ") || title.endsWith(" (closing)"));
  const viewerOf = (pane) => viewers?.[pane] ?? (focusedViewer?.pane === pane ? focusedViewer : null);
  const closes = (p) => {
    if (p.terminal) {
      const t = term.get(p.terminal);
      return machine(p.terminal) === (on ?? null) && hit(editorFileOf(t?.argv, t?.labels)) && !unsaved(p.title);
    }
    const v = p.mod === "vscode-viewer" && viewerOf(p.pane);
    return Boolean(v) && (v.on ?? null) === (on ?? null) && hit(v.file) && !v.dirty;
  };
  const closing = new Set(panes.filter(closes).map(p => p.pane));
  const out = [];
  for (const space of spaces ?? []) {
    const whole = space.tabs.filter(t => panes.some(p => p.tab === t.id) && panes.every(p => p.tab !== t.id || closing.has(p.pane)));
    whole.forEach((t, i) => out.push(["tab.close", whole.length === space.tabs.length && i === whole.length - 1 ? { id: t.id, confirmed: true } : { id: t.id }]));
    const shut = new Set(whole.map(t => t.id)), mine = new Set(space.tabs.map(t => t.id));
    for (const p of panes) if (closing.has(p.pane) && mine.has(p.tab) && !shut.has(p.tab)) out.push(["pane.close", { pane: p.pane }]);
  }
  return out;
}

// pane.split args showing the tab's file again on the right: the editor launcher with the same arguments (`argv` from
// the launcher on; in a remote space it runs on that machine), or a viewer pane.
export const splitArgs = ({ pane, argv, file, on }) => (argv
  ? { direction: "right", pane, argv: [...launcherArgv(argv[0]), ...argv.slice(1)] }
  : { direction: "right", pane, mod: "vscode-viewer", props: { file, on } });

// What Reopen Editor With… closes for pane `pane` in tab `tab`: null when the pane has unsaved changes (caller warns
// instead of discarding them), ["pane.close", { pane }] when the tab holds other panes, else ["tab.close", { id: tab }].
export function reopenClose({ tab, pane }, panes, viewers = {}, focusedViewer = null) {
  const p = panes.find(x => x.pane === pane);
  if (!p) return ["tab.close", { id: tab }];
  const unsaved = p.terminal
    ? isEditorTitle(p.title) && (p.title.startsWith("● ") || p.title.endsWith(" (closing)"))
    : p.mod === "vscode-viewer" && Boolean((viewers?.[p.pane] ?? (focusedViewer?.pane === p.pane ? focusedViewer : null))?.dirty);
  if (unsaved) return null;
  return panes.filter(x => x.tab === tab).length > 1 ? ["pane.close", { pane }] : ["tab.close", { id: tab }];
}

// [program, args] putting text on this computer's clipboard, or showing a path in its file manager.
export function clipboardCommand(os, text) {
  if (os === "win") return ["powershell", ["-NoProfile", "-NonInteractive", "-Command", `Set-Clipboard -Value '${String(text).replace(/['‘’‚‛]/g, "$&$&")}'`]];
  const tool = os === "mac" ? "pbcopy" : "if command -v wl-copy >/dev/null 2>&1; then wl-copy; else xclip -selection clipboard; fi";
  return ["sh", ["-c", `printf %s "$1" | { ${tool}; }`, "copy", text]];
}
export function revealCommand(os, path) {
  if (os === "win") return ["explorer.exe", [`/select,${path}`]];
  return os === "mac" ? ["open", ["-R", path]] : ["xdg-open", [parentOf(path)]];
}
