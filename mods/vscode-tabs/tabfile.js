// Which file a tab shows, for its right-click menu. No Herdr imports, so node tests load it.

// vscode-explorer's tab menu popup (its menu.js TabMenu): rows of 26px, separators of 9px, 10px padding, as its
// paths.js menuHeight gives for tabMenuItems (a fixed set of rows; the test checks it).
export const TAB_MENU = { width: 300, height: 393 };

// vscode-explorer's paths.js FILE_LABEL: a mod can't import another mod's files.
const FILE_LABEL = "vscode.file";
// Its restore.js LAUNCHER_LABEL: the launcher an editor ran, on its terminal since it was labelled for a restart.
const LAUNCHER_LABEL = "vscode.launcher";
// Its DETAILS and withDetails: remote editors' { [address]: { argv, labels } } (its details.js, from `hc get`), filled
// into terminals() rows that have no argv (Herdr's rows for another machine's terminals may lack them).
export const DETAILS = "vscode-explorer.terminal-details";
export const withDetails = (terminals, details) =>
  terminals.map(t => (Array.isArray(t.argv) || !details?.[t.address] ? t : { ...t, ...details[t.address] }));

// The file tab `id` of `space` shows, as the tab menu's props: { tab, file, on, pane, argv, root }. An editor tab is a
// terminal running the editor launcher (vsedit.sh or vsedit.ps1, as vscode-explorer's paths.js editorFileOf reads it: a mod can't
// import another mod's files), its file the argument after it and `argv` the launcher's arguments; a viewer tab is the
// vscode-viewer pane that shared itself as focused (`viewer`, its { pane, file, on }). null for any other tab, which
// keeps Herdr's menu. `root` (Copy Relative Path, Reopen's folder): the editor's folder, which is the Explorer root it
// was opened from, else the space's first terminal's folder, else the space folder. A tab holding more panes (move.js)
// gives its focused editor, else its first one.
// A warm editor (vscode-explorer's warm.js: started as `vsedit.sh --warm <key>`, handed its file later) carries the
// file as its terminal's FILE_LABEL (paths.js); `argv` is then the launcher's as if it had started with the file. So
// does an editor typed into the shell its terminal got back after a restart (vscode-explorer's restore.js): its argv is
// that shell's, the launcher its LAUNCHER_LABEL.
export function tabFileOf(id, space, panes, terminals, viewer) {
  const tabs = new Set((space?.tabs ?? []).map(t => t.id)), on = space?.machine ?? null;
  const spaceRoot = panes.find(p => tabs.has(p.tab) && p.terminal && p.cwd)?.cwd || space?.folder || null;
  const mine = panes.filter(p => p.tab === id).sort((a, b) => Number(Boolean(b.focused)) - Number(Boolean(a.focused)));
  for (const p of mine) {
    const term = p.terminal ? terminals.find(t => t.address === p.terminal) : null, argv = term?.argv;
    const i = Array.isArray(argv) ? argv.findIndex(a => /(^|[\\/])vsedit\.(sh|ps1)$/.test(a)) : -1, labelled = term?.labels?.[FILE_LABEL];
    const file = i >= 0 ? argv[i + 1] : null;
    if (typeof file === "string" && file && !file.startsWith("-")) return { tab: id, file, on, pane: p.pane, argv: argv.slice(i), root: p.cwd || spaceRoot };
    const launcher = i >= 0 ? argv[i] : term?.labels?.[LAUNCHER_LABEL];
    if (launcher && typeof labelled === "string" && labelled) return { tab: id, file: labelled, on, pane: p.pane, argv: [launcher, labelled, "--close-on-exit"], root: p.cwd || spaceRoot };
  }
  const v = viewer?.file && mine.find(p => p.mod === "vscode-viewer" && p.pane === viewer.pane);
  return v ? { tab: id, file: viewer.file, on: viewer.on ?? null, pane: v.pane, argv: null, root: spaceRoot } : null;
}

// An editor's terminal title (vsedit's OSC 2: "a.ts — vsedit", "● a.ts — vsedit" while a file in it is unsaved, then
// " (closing)" while its close dialog asks): "clean", "dirty" or "closing"; null for any other program's title.
export function editorTitleState(title) {
  const m = /^(● )?.+ — vsedit( \(closing\))?$/.exec(title ?? "");
  return m ? (m[2] ? "closing" : m[1] ? "dirty" : "clean") : null;
}

// A pane (panes() row) running an editor with unsaved changes, its close dialog asking or not.
export const isUnsaved = (p) => ["dirty", "closing"].includes(editorTitleState(p?.title));

// The tabs of `space` whose editor or viewer has unsaved changes (VS Code's dirty editors): the tab bar reads it on
// every render.
export function dirtyTabs(space, panes, viewerFiles = null) {
  const tabs = new Set((space?.tabs ?? []).map(t => t.id));
  return new Set(panes.filter(p => tabs.has(p.tab) && ((p.terminal && isUnsaved(p)) || (p.mod === "vscode-viewer" && viewerFiles?.[p.pane]?.dirty))).map(p => p.tab));
}
