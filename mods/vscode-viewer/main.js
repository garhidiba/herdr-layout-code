// A file editor for a tab: props { file: absolute path, on?: machine, install?: true (the terminal editor isn't on that
// machine yet: an Install Editor button asks the Explorer to install it, as its confirm dialog's yes does), preview?: true
// | "html" (shown rendered whatever its extension, as markdown or as HTML: the terminal editor's preview, editor/mdpreview.cjs) }.
// Opens straight into Herdr's built-in editor (Atom One Dark colors, VS Code's file-type recognition from langs.json),
// saves with Cmd+S ("vscode-viewer.save" in keys.json; a file on another machine through save.js), flags changes on disk, and shows a VS Code-style status bar.
// Images open as a preview that zooms and pans like the Image Viewer column (imagefit.js), videos as a still with Open in Player (from another machine both are fetched first:
// preview.js); markdown opens rendered, with Edit to switch to the editor; HTML too (as Markdown: html.js), with Open in Browser.
// CSV and TSV open as a spreadsheet grid of the buffer's text (csv.js, sheet.js), with Edit too; cells select, copy and
// edit in place there, writing into the same buffer.
// Auto save follows files.autoSave in <herdr home>/vscode-settings.json (shared with the terminal editor). A mod can't stop
// its tab from closing, so unsaved text is kept as a hot-exit backup in close() and offered back on the next open.
import { View, div, image, PathBuilder, Background } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView } from "gpui-base";
import { props, readTextFile, writeTextFile, exec, theme, appHome, nextCommand, focused, panes, spaces, run, shared, setShared } from "herdr";
import { CACHE, IMAGES, pathHash, statOf as statOn, cachePreview } from "./preview.js";
import { saveRemote, isConflictError } from "./save.js";
import { ImagePanel } from "./image.js";
import { place, zoomTo, zoomStep, pinchTo, wheelTo, dragTo, zoomKey, fitOrActual } from "./imagefit.js";
import { ownPane, closeOwnArgs } from "./pane.js";
import { htmlToMarkdown } from "./html.js";
import { csvRows, sheetOf, delimiterOf, editCells, rowChunks, reshape } from "./csv.js";
import { SheetGrid } from "./sheet.js";
import { diagnose, formatDiagnostic, nextDiagnosticIndex } from "./diagnostics.js";
// Herdr starts with PATH=/usr/bin:/bin, so Homebrew/user tools (node, code, codex, trash) are looked up here too.
const userExec = (cmd, args, opts) => exec("sh", ["-c", 'PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; exec "$0" "$@"', cmd, ...args], opts);

const ONE_DARK = {
  keyword: "#c678dd", string: "#98c379", comment: "#5c6370", function: "#61afef", type: "#e5c07b",
  number: "#d19a66", constant: "#d19a66", boolean: "#d19a66", variable: "#e06c75",
  operator: "#56b6c2", punctuation: "#abb2bf", "string.escape": "#56b6c2",
};
const ONE_LIGHT = {
  keyword: "#a626a4", string: "#50a14f", comment: "#a0a1a7", function: "#4078f2", type: "#c18401",
  number: "#986801", constant: "#986801", boolean: "#986801", variable: "#e45649",
  operator: "#0184bc", punctuation: "#383a42", "string.escape": "#0184bc",
};
function isLightHex(hex) {
  if (typeof hex !== "string") return false;
  const m = /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(hex.trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) >= 128;
}
const NAMES = {
  "source.go": "Go", "source.kotlin": "Kotlin", "source.ts": "TypeScript", "source.tsx": "TypeScript React", "source.js": "JavaScript",
  "source.js.jsx": "JavaScript React", "source.python": "Python", "source.rust": "Rust", "source.java": "Java", "source.shell": "Shell Script",
  "source.toml": "TOML", "source.json": "JSON", "source.json.comments": "JSON with Comments", "source.yaml": "YAML", "text.html.basic": "HTML",
  "source.css": "CSS", "source.css.scss": "SCSS", "text.html.markdown": "Markdown", "source.swift": "Swift", "source.dart": "Dart",
  "source.groovy": "Groovy", "source.dockerfile": "Dockerfile", "source.sql": "SQL", "source.c": "C", "source.cpp": "C++", "source.cs": "C#",
  "source.ruby": "Ruby", "source.php": "PHP", "source.lua": "Lua", "source.makefile": "Makefile", "text.xml": "XML", "source.ini": "Ini",
  "source.dotenv": "Dotenv", "source.diff": "Diff", "source.powershell": "PowerShell", "source.batchfile": "Batch",
};

// File name -> value in a { ext, files, prefixes } table: exact name, name prefix, longest extension.
function lookup(name, table) {
  const n = name.toLowerCase();
  if (table.files[n]) return table.files[n];
  for (const [prefix, value] of Object.entries(table.prefixes)) if (n.startsWith(prefix)) return value;
  const parts = n.split(".");
  for (let i = 1; i < parts.length; i++) { const v = table.ext[parts.slice(i).join(".")]; if (v) return v; }
  return null;
}

// Per-file-type role colors measured against VS Code's One Dark rendering (palettes.json: { ext: { role: hex } }).
let palettes = null;
const palettesReady = () => palettes ?? (palettes = readTextFile(`${appHome()}/mods/vscode-viewer/palettes.json`).then(t => JSON.parse(t)).catch(() => ({})));
// Extensions that share a measured palette with a sibling.
const ALIAS = { kts: "kt", yml: "yaml", mjs: "js", cjs: "js", mts: "ts", cts: "ts", h: "c", hpp: "cpp", cc: "cpp", cxx: "cpp", hh: "cpp",
  bash: "sh", zsh: "sh", jsonc: "json", htm: "html", scss: "css", less: "css", pyi: "py" };
const extOf = (name) => { const n = name.toLowerCase(), e = n.includes(".") ? n.split(".").pop() : n; return ALIAS[e] ?? e; };
// Atom One Dark / One Light editor colors.
const editorColors = (light) => light
  ? { bg: "#fafafa", fg: "#383a42", checker: "#e5e5e6" }
  : { bg: "#282c34", fg: "#abb2bf", checker: "#323842" };

// What the tab shows: an image preview, a video still, markdown, HTML or CSV/TSV (preview + editor) or code. Extension -> format name.
const VIDEOS = { mp4: "MPEG-4", m4v: "MPEG-4", mov: "QuickTime", webm: "WebM", mkv: "Matroska", avi: "AVI" };
const MARKDOWN = ["md", "markdown", "mdx", "mkd"], HTML = ["html", "htm"], CSV = ["csv", "tsv"];
function kindOf(name) {
  const n = name.toLowerCase(), e = n.includes(".") ? n.split(".").pop() : "";
  return IMAGES[e] ? "image" : VIDEOS[e] ? "video" : MARKDOWN.includes(e) ? "markdown" : HTML.includes(e) ? "html" : CSV.includes(e) ? "csv" : "code";
}
// Kinds that open rendered, with Edit to switch to the editor.
const PREVIEWS = ["markdown", "html", "csv"];
// Rows one sheet change writes per tick (about 0.1 ms each in the app's engine, and a call is cut off near 50 ms).
const SHEET_CHUNK_ROWS = 80;
const sizeText = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
// `sips -g pixelWidth -g pixelHeight` output -> { width, height } (null when it has none).
function sipsSize(out) {
  const w = /pixelWidth: (\d+)/.exec(out ?? ""), h = /pixelHeight: (\d+)/.exec(out ?? "");
  return w && h ? { width: +w[1], height: +h[1] } : null;
}
// The image tab's own view (imagefit.js): the picture fits, never enlarged past its pixels.
const FIT_VIEW = Object.freeze({ fit: "shrink", scale: 1, x: null, y: null });
// Hot-exit backups: <app>/mods/vscode-viewer/.backups/<path hash>.json, the format editor/backup.cjs reads and writes:
// { path, text, cursor, time, mtimeMs, size } (mtimeMs/size: the file on disk at backup time; compared to the second).
const BACKUPS = "mods/vscode-viewer/.backups";
// Loads in a row (3 s apart, 1 s for a local markdown preview) a file must be missing before its viewer closes.
const MISSING_CHECKS = 2;
// Previews go through the shared cache (preview.js cachePreview: CACHE, pathHash).
const statOf = (file, on = null) => statOn(exec, file, on);
// VS Code settings files allow comments and trailing commas.
const loose = (s) => JSON.parse(s.replace(/^\uFEFF/, "").replace(/("(?:[^"\\]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) => str ?? "").replace(/,(\s*[}\]])/g, "$1"));
// files.autoSave / files.autoSaveDelay / workbench.colorTheme from vscode-settings.json; defaults when missing or invalid.
async function readAutoSave() {
  try {
    const raw = loose(await readTextFile(`${appHome()}/vscode-settings.json`));
    const mode = ["afterDelay", "onFocusChange"].includes(raw["files.autoSave"]) ? raw["files.autoSave"] : "off";
    const d = Number(raw["files.autoSaveDelay"]);
    const colorTheme = ["auto", "dark", "light"].includes(raw["workbench.colorTheme"]) ? raw["workbench.colorTheme"] : "auto";
    return { mode, delay: Number.isFinite(d) && raw["files.autoSaveDelay"] != null ? Math.max(0.1, Math.min(3600, d)) : 1, colorTheme };
  } catch { return { mode: "off", delay: 1, colorTheme: "auto" }; }
}
const timeText = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const RECT = () => PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();

const tables = {};  // shared by every viewer: highlighter names (langs.json) and VS Code language scopes (vscode/index.json)
const tableReady = (path) => tables[path] ??= readTextFile(`${appHome()}/mods/vscode-viewer/${path}`).then(t => JSON.parse(t)).catch(() => ({ ext: {}, files: {}, prefixes: {} }));

// Material Icon Theme icon for a file name (the Explorer's table): exact name, then the longest extension.
function fileIcon(name, m) {
  if (!m?.names) return null;
  const n = name.toLowerCase();
  if (m.names[n]) return m.names[n];
  const parts = n.split(".");
  for (let i = 1; i < parts.length; i++) { const e = m.ext[parts.slice(i).join(".")]; if (e) return e; }
  return m.file;
}

// What VS Code's status bar shows besides the language: line endings and the indentation the file uses.
function facts(text) {
  const lines = text.split(/\r\n|\r|\n/);
  let tabs = 0; const steps = {};
  for (const l of lines.slice(0, 2000)) {
    if (l.startsWith("\t")) tabs++;
    else { const m = l.match(/^( +)\S/); if (m && m[1].length <= 8) steps[m[1].length] = (steps[m[1].length] ?? 0) + 1; }
  }
  const spaceLines = Object.values(steps).reduce((a, b) => a + b, 0);
  const step = Object.keys(steps).map(Number).sort((a, b) => a - b).find(k => steps[k] >= Math.max(2, spaceLines * 0.1)) ?? 4;
  return { lines: lines.length, eol: text.includes("\r\n") ? "CRLF" : "LF", indent: tabs > spaceLines ? "Tabs" : `Spaces: ${step}` };
}

export default class Viewer extends View {
  init(given, cx) {
    // The side panel's Image Viewer and its zoom dialog are this mod too (image.js), sharing its preview cache.
    if (props()?.imagePanel || props()?.imageModal) return void (this.imageView = new ImagePanel(cx));
    const p = { ...props(), ...given };
    this.file = p.file; this.on = p.on ?? null; this.install = p.on && p.install ? "offer" : null;
    this.text = null;          // what is on disk, as last read or written
    this.code = null; this.dirty = false; this.conflict = false; this.wrap = false;
    this.error = null; this.table = null; this.language = "Plain Text"; this.facts = null;
    this.kind = p.preview === "html" ? "html" : p.preview ? "markdown" : kindOf(this.file ?? ""); this.preview = PREVIEWS.includes(this.kind); this.img = null;
    // The CSV preview: its parsed sheet (parseSheet), its grid (sheet.js) and the sheet's undo/redo (editSheet).
    this.sheet = null; this.sheetUndo = []; this.sheetRedo = [];
    // The image preview's zoom, as the Image Viewer column's (imagefit.js): its view state, the picture area's size, a
    // drag running, the last pinch step's time (wheelTo), and the focus its keys need.
    if (this.kind === "image") { this.zoom = FIT_VIEW; this.zoomView = null; this.zoomDrag = null; this.pinchAt = 0; this.imageFocus = cx.focus_handle(); }
    if (this.kind === "csv") this.grid = new SheetGrid(cx, { commit: (edits, cx) => this.editSheet(edits, cx),
      reshape: (op, cx) => this.reshapeSheet(op, cx), undo: (cx) => this.undoSheet(false, cx), redo: (cx) => this.undoSheet(true, cx) });
    this.autoSave = { mode: "off", delay: 1, colorTheme: "auto" }; this.autoToken = 0; this.hadFocus = false; this.restore = null; this.pane = null; this.missing = 0; this.lastLight = undefined;
    this.scope = null; this.diagnostics = []; this.diagIndex = 0; this.diagToken = 0;
    this.load(cx);
    // Every 3 s; a local markdown preview every second, so it follows the terminal editor's saves.
    let tick = 0;
    cx.timer.every(1000, cx => { if (++tick % 3 === 0 || (this.preview && !this.on)) this.load(cx); });
    cx.spawn(async cx => { for (;;) { const c = await nextCommand(); if (c === "save") await this.save(cx); } });
    // onFocusChange: save when this tab stops being the focused pane.
    cx.timer.every(500, cx => {
      const mine = this.ownPaneId();
      const now = !!mine && focused()?.pane === mine;
      if (this.hadFocus && !now && this.autoSave.mode === "onFocusChange") this.save(cx);
      // The Explorer reveals the focused tab's file (its autoReveal).
      if (now && !this.hadFocus) setShared("vscode-viewer.focused", { pane: mine, file: this.file, on: this.on });
      // Every viewer pane's file, for moving it to another tab (vscode-tabs' move.js VIEWER_FILES), and whether it is
      // unsaved, so the Explorer's Delete leaves it open (its paths.js closesForDeleted); gone panes dropped.
      const files = shared("vscode-viewer.files") ?? {};
      if (mine && (files[mine]?.file !== this.file || files[mine]?.on !== this.on || files[mine]?.dirty !== this.dirty)) {
        const live = new Set(panes().map(p => p.pane));
        setShared("vscode-viewer.files", { ...Object.fromEntries(Object.entries(files).filter(([k]) => live.has(k))), [mine]: { file: this.file, on: this.on, dirty: this.dirty } });
      }
      this.hadFocus = now;
    });
  }

  // Its own pane: props().pane (Herdr gives a tab's mod none), else learnPane's, else the only viewer pane there is.
  ownPaneId() {
    const viewers = panes().filter(p => p.mod === "vscode-viewer");
    return props().pane ?? this.pane ?? (viewers.length === 1 ? viewers[0].pane : null);
  }

  // A local file missing MISSING_CHECKS loads in a row was deleted outside Herdr (a shell's rm, a git checkout): the
  // viewer closes its pane (its tab when alone in it), as the Explorer's Delete does, unless it holds unsaved text. A
  // remote file stays: its machine may only be unreachable.
  noteMissing(gone) {
    this.missing = gone ? this.missing + 1 : 0;
    if (this.missing < MISSING_CHECKS || this.dirty || this.on || this.closing) return;
    const pane = this.ownPaneId(), args = pane && closeOwnArgs(pane, panes(), spaces());
    if (!args) return;
    this.closing = true;
    run(...args);
  }

  // Learns its own pane while on screen (pane.js ownPane: laid out or under the pointer means in the shown tab) and shares
  // its file for moving it to another tab at once (vscode-tabs' move.js VIEWER_FILES; gone panes dropped).
  learnPane(bounds) {
    if (this.pane || props().pane) return;
    const tab = spaces().find(s => s.active)?.tabs.find(t => t.active)?.id;
    const pane = ownPane({ panes: panes(), tab, bounds, headers: shared("vscode-pane.bounds") });
    const files = shared("vscode-viewer.files") ?? {}, live = new Set(panes().map(p => p.pane));
    if (!pane || (files[pane] && files[pane].file !== this.file)) return; // another viewer's, as its opener recorded it
    this.pane = pane;
    setShared("vscode-viewer.files", { ...Object.fromEntries(Object.entries(files).filter(([k]) => live.has(k))), [this.pane]: { file: this.file, on: this.on } });
  }

  // Herdr calls this when the tab closes: keep unsaved text as a hot-exit backup (bounded: one stat and one write).
  async close() {
    if (this.imageView) return this.imageView.close?.();
    if (!this.code || !this.dirty) return;
    try {
      // A remote file isn't asked about on the way out (its machine may be slow or gone): its backup keeps which
      // machine and which text it was loaded as instead (`on`, `base`: pathHash of that text).
      const st = this.on ? null : await statOf(this.file);
      const dir = `${appHome()}/${BACKUPS}`, out = this.backupPath();
      await exec("mkdir", ["-p", "-m", "700", dir]);
      await exec("chmod", ["700", dir]).catch(() => {});
      await writeTextFile(out, JSON.stringify({ path: this.file, text: this.code.value(), cursor: null, time: Date.now(),
        mtimeMs: st ? st.mtime * 1000 : null, size: st?.size ?? null, ...(this.on ? { on: this.on, base: pathHash(this.text ?? "") } : {}) }));
      await exec("chmod", ["600", out]).catch(() => {});
    } catch {}
  }
  backupPath() { return `${appHome()}/${BACKUPS}/${pathHash(this.on ? `${this.on}:${this.file}` : this.file)}.json`; }
  removeBackup() { exec("rm", ["-f", this.backupPath()]).catch(() => {}); }
  // On first load: a backup with other text than the disk is offered back.
  async findBackup(disk) {
    const b = await readTextFile(this.backupPath()).then(t => JSON.parse(t)).catch(() => null);
    if (!b || b.path !== this.file || (b.on ?? null) !== this.on || typeof b.text !== "string") return;
    if (b.text === disk) return this.removeBackup();
    const st = this.on ? null : await statOf(this.file);
    const changed = this.on ? b.base !== pathHash(disk) : b.mtimeMs == null ? !!st : !st || Math.floor(b.mtimeMs / 1000) !== st.mtime || b.size !== st.size;
    this.restore = { text: b.text, time: b.time, changed };
  }
  restoreBackup(cx) {
    const r = this.restore;
    this.restore = null;
    if (!r || !this.code) return cx.notify();
    this.preview = false; this.build(r.text); this.dirty = r.text !== this.text;
    cx.notify();
  }
  discardBackup(cx) { this.restore = null; this.removeBackup(); cx.notify(); }
  // afterDelay: save `delay` seconds after the last change (a newer change restarts the wait).
  scheduleAutoSave(cx) {
    if (this.autoSave.mode !== "afterDelay" || !this.dirty) return;
    const token = ++this.autoToken;
    cx.timer.after(this.autoSave.delay * 1000, cx => { if (token === this.autoToken && !this.conflict) this.save(cx); });
  }

  refreshDiagnostics(value) {
    this.diagnostics = this.scope && typeof value === "string" ? diagnose(value, this.scope) : [];
    if (this.diagIndex >= this.diagnostics.length) this.diagIndex = 0;
  }
  scheduleDiagnostics(cx) {
    if (!this.scope || !this.code) return;
    const token = ++this.diagToken;
    cx.timer.after(250, cx => {
      if (token !== this.diagToken || !this.code) return;
      this.refreshDiagnostics(this.code.value());
      cx.notify();
    });
  }
  jumpToDiagnostic(cx) {
    if (!this.code || !this.diagnostics.length) return;
    const d = this.diagnostics[this.diagIndex] ?? this.diagnostics[0];
    if (this.preview) this.preview = false;
    this.code.set_selected_range({ start: d.start, end: d.end });
    this.code.focus();
    this.diagIndex = nextDiagnosticIndex(this.diagnostics, this.diagIndex);
    cx.notify();
  }

  isLight(t) {
    const ct = this.autoSave?.colorTheme;
    if (ct === "light") return true;
    if (ct === "dark") return false;
    return isLightHex(t.background);
  }

  build(value, light = this.lastLight ?? this.isLight(theme())) {
    this.code?.release();
    this.lastLight = light;
    const name = this.file.split("/").pop();
    this.code = EditorState.new({ language: lookup(name, this.table) ?? "text", value, font_size: 13,
      soft_wrap: this.wrap, syntax: light ? ONE_LIGHT : { ...ONE_DARK, ...(this.palette ?? {}) } });
    this.refreshDiagnostics(value);
    this.code.on("change", (_e, cx) => {
      this.dirty = this.code.value() !== this.text;
      this.scheduleAutoSave(cx);
      this.scheduleDiagnostics(cx);
      cx.notify();
    });
  }

  // Untouched buffers follow the disk; edited ones only flag a conflict.
  load(cx) {
    cx.spawn(async cx => {
      try {
        this.autoSave = await readAutoSave();
        if (!this.table) {
          this.table = await tableReady("langs.json");
          this.palette = (await palettesReady())[extOf(this.file.split("/").pop())];
          this.icon = fileIcon(this.file.split("/").pop(), await tableReady("../vscode-explorer/icons.json"));
          const scope = lookup(this.file.split("/").pop(), await tableReady("vscode/index.json"));
          this.scope = scope;
          this.language = scope ? NAMES[scope] ?? scope.replace(/^(source|text)\./, "") : "Plain Text";
        }
        if (this.kind === "image" || this.kind === "video") return await this.loadPreview(cx);
        const saves = this.saves;
        const disk = await readTextFile(this.file, { on: this.on });
        // A read that overlapped a save may hold the text from before (or, remotely, from during) it.
        if (this.saving || saves !== this.saves) return;
        this.noteMissing(disk === null);
        if (disk === null) this.error = "This file is no longer available";
        else if (disk.includes("\0")) { this.code?.release(); this.code = null; this.error = "Binary file · no text preview"; }
        else if (disk !== this.text) {
          if (this.dirty) this.conflict = true;
          else {
            const first = this.text === null;
            this.error = null; this.conflict = false; this.text = disk; this.facts = facts(disk); this.build(disk);
            if (first) await this.findBackup(disk);
          }
        }
      } catch { this.error = "Cannot open this file (binary or larger than 1 MiB)"; }
      finally { this.parseSheet(cx); cx.notify(); }
    });
  }

  // Re-copies the image (or the video's still) into the cache when its mtime or size changes, dropping this file's older
  // copies; a remote file is fetched first (preview.js), and not again after a failure until it changes.
  async loadPreview(cx) {
    if (this.copying) return;
    this.copying = true;
    try {
      const st = await statOf(this.file, this.on);
      this.noteMissing(!st);
      if (!st) { this.img = null; this.error = "This file is no longer available"; return; }
      const { mtime, size } = st, key = `${mtime}-${size}`;
      if (this.img?.key === key || this.failed === key) return;
      const dir = `${appHome()}/${CACHE}`, id = pathHash(this.on ? `${this.on}:${this.file}` : this.file);
      if (this.on) { this.img = null; this.error = null; this.fetching = `Fetching from ${this.on}…`; cx.notify(); }
      let made;
      try {
        made = await cachePreview(exec, { dir, id, file: this.file, on: this.on, kind: this.kind, ext: extOf(this.file), st,
          progress: p => { this.fetching = `Fetching from ${this.on}… ${Math.round(p * 100)}%`; cx.notify(); } });
      } catch (e) { this.img = null; this.error = e.message; this.failed = key; return; }
      finally { this.fetching = null; }
      const dims = this.kind === "image" ? await exec("sips", ["-g", "pixelWidth", "-g", "pixelHeight", made.local]).then(r => sipsSize(r.stdout)).catch(() => null) : null;
      this.img = { key, path: `${CACHE}/${made.shown}`, local: made.local, size, dims }; this.error = null; this.failed = null;
    } finally { this.copying = false; }
  }

  // Writes only if the disk still holds what was loaded; otherwise the conflict banner decides. A remote file goes
  // through save.js, read back first instead, as writeTextFile's `expected` can't reach it (a change landing between
  // that read and the write isn't caught); a remote write that fails keeps the buffer and says why (saveError).
  async save(cx, force = false) {
    if (!this.code || !this.dirty || this.saving) return;
    const value = this.code.value();
    this.saving = true;
    try {
      if (!this.on) await writeTextFile(this.file, value, force ? await readTextFile(this.file) : this.text);
      else if (!force && await readTextFile(this.file, { on: this.on }).catch(() => undefined) !== this.text) throw new Error("conflict");
      else await saveRemote(exec, writeTextFile, { on: this.on, path: this.file, text: value, tmp: `${appHome()}/${CACHE}/${pathHash(`${this.on}:${this.file}`)}.save.part` });
      this.text = value; this.facts = facts(value); this.dirty = this.code.value() !== value; this.conflict = false; this.error = null; this.saveError = null;
      this.removeBackup();
    } catch (e) {
      if (this.on ? e?.message === "conflict" : isConflictError(e)) this.conflict = true;
      else this.saveError = String(e?.message ?? e);
    }
    finally { this.saving = false; this.saves = (this.saves ?? 0) + 1; }
    if (!this.saveError) this.scheduleAutoSave(cx);  // typing that went on during the save
    cx.notify();
  }

  // The Explorer's install (vscode-explorer remote.js: INSTALL_REQUEST, then its install-remote command); its toasts
  // tell how it went, and the file's next open takes the editor.
  installEditor(cx) {
    setShared("vscode-explorer.remote-install", { machine: this.on, at: Date.now() });
    run("vscode-explorer.install-remote");
    this.install = "asked";
    cx.notify();
  }

  revert(cx) { this.dirty = false; this.conflict = false; this.text = null; this.restore = null; this.removeBackup(); this.load(cx); }

  toggleWrap(cx) {
    this.wrap = !this.wrap;
    if (this.code) this.build(this.code.value());
    cx.notify();
  }

  // An HTML buffer as Markdown, converted again only when it changed.
  htmlText(value) {
    if (this.htmlSource !== value) { this.htmlSource = value; this.htmlMarkdown = htmlToMarkdown(value); }
    return this.htmlMarkdown;
  }

  // The CSV/TSV preview's sheet (csv.js) of the buffer, parsed again only when it changed, a few ms per tick outside
  // render (a long call there is cut off; a 1 MiB file takes about a second): this.sheet is null until done, while
  // this.sheetRows counts rows read. A newer buffer drops an unfinished parse.
  // The sheet's undo stack goes with it, its offsets no longer holding, unless the undo itself asked (`keepUndo`).
  parseSheet(cx, keepUndo = false) {
    if (this.kind !== "csv" || !this.preview || !this.code || this.sheetSource === this.code.value()) return;
    if (!keepUndo) { this.sheetUndo = []; this.sheetRedo = []; }
    const value = this.sheetSource = this.code.value(), rows = [], starts = [], it = csvRows(value, delimiterOf(this.file), starts);
    this.sheet = null; this.sheetRows = 0;
    cx.spawn(async cx => {
      for (let r = { done: false }; ;) {
        for (const until = Date.now() + 8; Date.now() < until && !(r = it.next()).done;) rows.push(r.value);
        if (this.sheetSource !== value) return;
        if (r.done) { this.sheet = sheetOf(rows, starts); return cx.notify(); }
        this.sheetRows = rows.length; cx.notify();
        await cx.sleep(1);
      }
    });
  }

  // Cell edits from the sheet (sheet.js), written into the buffer as one change (csv.js editCells: only the edited
  // fields' text) the way typing in the editor would, so dirty, ⌘S, auto save, Edit and the editor's own undo follow.
  // The sheet updates in place rather than parsing again. Its own ⌘Z/⌘⇧Z stack keeps each change's before and after.
  // Many rows (a cleared column, a big paste) go a chunk of rows per tick, each its own change, since a long call is cut
  // off; the sheet's undo takes them back together. Another commit waits for a chunked one to finish (returns false).
  editSheet(edits, cx) {
    if (!this.sheet || !this.code || this.sheetBusy || this.code.value() !== this.sheetSource) return false;
    const group = [], chunks = rowChunks(edits, SHEET_CHUNK_ROWS), sep = delimiterOf(this.file);
    const step = (chunk) => {
      const text = this.code.value();
      if (text !== this.sheetSource) return false;  // changed elsewhere meanwhile: a parse is on its way
      const ch = editCells(text, this.sheet, sep, chunk);
      if (ch) {
        this.applySheetChange(ch.start, ch.end, ch.insert);
        group.push({ start: ch.start, before: text.slice(ch.start, ch.end), after: ch.insert });
        this.sheetSource = this.code.value();
      }
      return true;
    };
    const done = () => { if (group.length) { this.sheetUndo.push(group); this.sheetRedo = []; } this.sheetBusy = false; };
    step(chunks.shift());
    if (!chunks.length) { done(); cx.notify(); return true; }
    this.sheetBusy = true;
    cx.spawn(async cx => {
      try { while (chunks.length) { cx.notify(); await cx.sleep(1); if (!step(chunks.shift())) break; } }
      finally { done(); cx.notify(); }
    });
    return true;
  }
  applySheetChange(start, end, insert) { this.code.set_selected_range({ start, end }); this.code.replace(insert); }
  // Rows or columns inserted, copied or deleted from the sheet (csv.js reshape `op`), written into the buffer as its
  // changes for a few ms per tick, then parsed again; one step on the sheet's undo. Returns whether it started.
  reshapeSheet(op, cx) {
    if (!this.sheet || !this.code || this.sheetBusy || this.code.value() !== this.sheetSource) return false;
    const it = reshape(this.sheetSource, this.sheet, delimiterOf(this.file), op, SHEET_CHUNK_ROWS), group = [];
    let lost = false;  // the buffer changed another way meanwhile: stop, and the parse it starts drops the undo
    const step = () => {
      if ((lost = this.code.value() !== this.sheetSource)) return false;
      for (const until = Date.now() + 8; Date.now() < until;) {
        const n = it.next();
        if (n.done) return false;
        const { start, end, insert } = n.value;
        group.push({ start, before: this.sheetSource.slice(start, end), after: insert });
        this.applySheetChange(start, end, insert);
        this.sheetSource = this.code.value();
      }
      return true;
    };
    const done = (cx) => {
      this.sheetBusy = false;
      if (!lost && group.length) { this.sheetUndo.push(group); this.sheetRedo = []; this.sheetSource = null; }
      this.parseSheet(cx, !lost);
      cx.notify();
    };
    if (!step()) { done(cx); return true; }
    this.sheetBusy = true;
    cx.spawn(async cx => {
      try { do { cx.notify(); await cx.sleep(1); } while (step()); }
      finally { done(cx); }
    });
    return true;
  }
  // Undo (or redo) the sheet's last commit, its changes in reverse (or in order); the sheet is parsed again after it.
  // A buffer changed since another way (the editor, the disk) drops the stacks.
  undoSheet(redo, cx) {
    if (!this.code || this.sheetBusy) return;
    if (this.code.value() !== this.sheetSource) { this.sheetUndo = []; this.sheetRedo = []; return; }
    const group = (redo ? this.sheetRedo : this.sheetUndo).pop();
    if (!group) return;
    for (const op of redo ? group : [...group].reverse()) {
      const [now, then] = redo ? [op.before, op.after] : [op.after, op.before];
      this.applySheetChange(op.start, op.start + now.length, then);
    }
    (redo ? this.sheetUndo : this.sheetRedo).push(group);
    this.parseSheet(cx, true);
    cx.notify();
  }

  // The image's zoom (imagefit.js), when its size and the area's are known: [dims, view, placed], else null.
  zoomed() {
    const d = this.kind === "image" ? this.img?.dims : null, v = this.zoomView;
    return d && v ? [d, v, place(this.zoom, d, v)] : null;
  }
  setZoom(next, cx) { if (next) { this.zoom = next; cx.notify(); } }

  // The image preview, zoomed as the Image Viewer column: a trackpad pinch or ⌘/Ctrl+wheel at the pointer, a plain wheel
  // or a drag pans a picture larger than the view, a double-click goes between the fit and actual size, keys + - 0.
  imageBody(c) {
    const z = this.zoomed(), [d, v, p] = z ?? [], large = Boolean(z) && (p.width > v.width + 0.5 || p.height > v.height + 0.5);
    return div().id("image-tab").flex_1().min_h(0).relative().overflow_hidden().bg(c.bg).track_focus(this.imageFocus)
      .child(window.paint_path(RECT(), Background.checkerboard(c.checker, 8)).absolute().top(0).left(0).size_full())
      .on_size_change((s, cx) => { if (s.width !== v?.width || s.height !== v?.height) { this.zoomView = s; cx.notify(); } })
      .on_key_down((e, cx) => {
        if (!z || e.modifiers.platform || e.modifiers.control) return;
        const next = zoomKey(this.zoom, d, v, e.key_char ?? e.key);
        if (next) { this.setZoom(next, cx); cx.stop_propagation(); }
      })
      .on_pinch((e, cx) => { if (z) { this.pinchAt = Date.now(); this.setZoom(pinchTo(this.zoom, d, v, e.delta, e.local_position), cx); } })
      .on_scroll_wheel((e, cx) => { if (z) this.setZoom(wheelTo(this.zoom, d, v, e, Date.now() - this.pinchAt), cx); })
      .on_mouse_down("left", (e, cx) => {
        this.imageFocus.focus();
        if (!z) return;
        if (e.click_count === 2) { this.zoomDrag = null; return this.setZoom(fitOrActual(this.zoom, d, v, e.local_position, FIT_VIEW.fit), cx); }
        if (large) this.zoomDrag = { at: e.position, x: p.x, y: p.y };
      })
      .on_mouse_move((e, cx) => { if (z && this.zoomDrag) this.setZoom(dragTo(this.zoom, d, v, this.zoomDrag, e.position), cx); })
      .on_mouse_up("left", (_e, cx) => { if (this.zoomDrag) { this.zoomDrag = null; cx.notify(); } })
      .on_hover((on) => { if (!on) this.zoomDrag = null; })
      .when(large, el => this.zoomDrag ? el.cursor_grabbing() : el.cursor_grab())
      // A size sips couldn't read: shown whole, without zoom.
      .child(z ? image(this.img.path).absolute().left(p.x).top(p.y).w(p.width).h(p.height)
        : v_flex().size_full().items_center().justify_center().child(image(this.img.path).max_w("100%").max_h("100%")));
  }

  body(t, cx, light) {
    const c = editorColors(light);
    if (this.kind === "image" && this.img) return this.imageBody(c);
    if (this.kind === "image" || this.kind === "video") return this.img
      ? v_flex().flex_1().min_h(0).relative().items_center().justify_center().p(16).overflow_hidden().bg(c.bg)
        .child(window.paint_path(RECT(), Background.checkerboard(c.checker, 8)).absolute().top(0).left(0).size_full())
        .child(image(this.img.path).max_w("100%").max_h("100%"))
      : div().p(12).text_color(t.dim).child(this.error || this.fetching || `Loading ${this.kind}…`);
    if (!this.code) return div().p(12).text_color(t.dim).child(this.error || "Loading file…");
    if (this.preview && this.kind === "csv") return this.sheet?.cols
      ? this.grid.render(this.sheet, { bg: c.bg, fg: c.fg, grid: t.border, head: t.chrome, dim: t.dim, accent: t.accent ?? (light ? "#4078f2" : "#61afef"), hover: t.hover }, false, cx)
      : div().flex_1().p(12).bg(c.bg).text_color(t.dim).child(this.sheet ? "Empty file" : `Reading rows… ${(this.sheetRows ?? 0).toLocaleString()}`);
    if (this.preview) return TextView.markdown("preview", this.kind === "html" ? this.htmlText(this.code.value()) : this.code.value()).scrollable(true).selectable(true)
      .flex_1().min_h(0).px(28).py(16).bg(c.bg).text_color(c.fg).text_size(14);
    return Editor.new(this.code).flex_1().min_h(0).bg(c.bg).text_color(c.fg);
  }

  render(cx) {
    if (this.imageView) return this.imageView.render(cx);
    const t = theme(), light = this.isLight(t), warn = light ? "#c18401" : "#e5c07b", err = light ? "#e45649" : "#e06c75";
    if (this.code && this.lastLight !== undefined && this.lastLight !== light) {
      const sel = typeof this.code.selected_range === "function" ? this.code.selected_range() : null;
      this.build(this.code.value(), light);
      if (sel) this.code.set_selected_range(sel);
    }
    const text = this.kind !== "image" && this.kind !== "video", zoomed = this.zoomed(), parts = (this.file ?? "").split("/").filter(Boolean), name = parts[parts.length - 1] ?? "";
    const diag = text ? formatDiagnostic(this.diagnostics, this.diagIndex) : null;
    // Ghost buttons like VS Code's editor actions: no fill until hovered or active.
    const button = (id, label, onClick, on = false) => div().id(id).px(7).h(22).flex().items_center().rounded(4).cursor_pointer().text_size(11.5)
      .text_color(on ? t.foreground : t.muted).when(on, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).on_click((_e, cx) => onClick(cx)).child(label);
    // Breadcrumbs: the last folders, then the file with its Material icon, as VS Code draws them.
    const crumbs = h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12.5).text_color(t.muted).overflow_hidden()
      .children(parts.slice(-4, -1).flatMap(p => [div().flex_none().child(p), div().flex_none().text_color(t.dim).child("›")]))
      .when(Boolean(this.icon), el => el.child(image(`mods/vscode-explorer/icons/${this.icon}.svg`).w(15).h(15).flex_none()))
      .child(div().flex_none().text_color(t.foreground).child(name));
    return v_flex().id("viewer").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change(() => this.learnPane(null))
      // The CSV sheet's drags follow the pointer across the whole viewer (sheet.js pointerMove).
      .on_mouse_move((e, cx) => { this.learnPane(e.bounds); this.grid?.pointerMove(e, cx); })
      .on_mouse_up("left", () => this.grid?.pointerUp())
      .on_hover((on) => { if (!on) this.grid?.pointerUp(); })
      .on_mouse_down("left", (e) => this.learnPane(e.bounds ?? null))
      .child(h_flex().h(30).flex_none().pl(16).pr(10).gap(6).items_center()
        .child(crumbs)
        .when(this.dirty, el => el.child(div().size(8).rounded(4).bg(warn).flex_none()))
        // The image's zoom: − / its % (click: actual size) / + / Fit.
        .when(Boolean(zoomed), el => el.child(button("zoom-out", "−", cx => this.setZoom(zoomStep(this.zoom, zoomed[0], zoomed[1], -1), cx)))
          .child(button("zoom-actual", `${Math.round(zoomed[2].scale * 100)}%`, cx => this.setZoom(zoomTo(this.zoom, zoomed[0], zoomed[1], 1), cx)))
          .child(button("zoom-in", "+", cx => this.setZoom(zoomStep(this.zoom, zoomed[0], zoomed[1], 1), cx)))
          .child(button("zoom-fit", "Fit", cx => this.setZoom(FIT_VIEW, cx), Boolean(this.zoom.fit))))
        .when(PREVIEWS.includes(this.kind), el => el.child(button("preview", this.preview ? "Edit" : "Preview", cx => { this.preview = !this.preview; this.parseSheet(cx); cx.notify(); })))
        .when(this.kind === "html" && !this.on, el => el.child(button("browser", "Open in Browser", () => exec("open", [this.file]).catch(() => {}))))
        .when(text && !this.preview, el => el.child(button("wrap", "Wrap", cx => this.toggleWrap(cx), this.wrap)))
        .when(this.dirty, el => el.child(button("revert", "Revert", cx => this.revert(cx))))
        .when(this.kind === "video" && Boolean(this.img), el => el.child(button("play", "Open in Player", () => exec("open", [this.img.local]).catch(() => {}))))
        .when(Boolean(this.install), el => el.child(button("install", this.install === "asked" ? "Installing…" : `Install Editor on ${this.on}`, cx => this.install === "offer" && this.installEditor(cx))))
        .when(!this.on, el => el.child(button("vscode", "Open in VS Code", () => userExec("code", [this.file]).catch(() => {}))))
        .when(text, el => el.child(button("save", this.dirty ? "Save ⌘S" : "Saved", cx => this.save(cx), this.dirty))))
      .when(this.conflict, el => el.child(h_flex().flex_none().px(14).py(6).gap(10).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().text_color(warn).child("This file changed on disk."))
        .child(button("reload", "Reload (discard my edits)", cx => this.revert(cx)))
        .child(button("overwrite", "Overwrite", cx => this.save(cx, true)))))
      .when(Boolean(this.saveError), el => el.child(h_flex().flex_none().px(14).py(6).gap(10).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().text_color(err).child(`${this.saveError} · your edits are kept.`))
        .child(button("retry-save", "Retry", cx => this.save(cx)))
        .child(button("dismiss-save", "Dismiss", cx => { this.saveError = null; cx.notify(); }))))
      .when(Boolean(this.restore), el => el.child(h_flex().flex_none().px(14).py(6).gap(10).items_center().bg(t.chrome).border_b(1).border_color(t.border).text_size(12)
        .child(div().flex_1().text_color(warn).child(`Restore unsaved changes from ${timeText(this.restore.time)}?${this.restore.changed ? " The file has changed on disk since." : ""}`))
        .child(button("restore", "Restore", cx => this.restoreBackup(cx)))
        .child(button("discard", "Discard", cx => this.discardBackup(cx)))))
      .child(this.body(t, cx, light))
      .child(h_flex().h(22).flex_none().px(12).gap(16).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.5).text_color(t.muted)
        .child(div().child(text ? this.language : IMAGES[extOf(this.file)] ?? VIDEOS[extOf(this.file)]))
        .when(Boolean(this.on), el => el.child(div().child(`On ${this.on}`)))
        .when(text && this.autoSave.mode !== "off", el => el.child(div().child(this.autoSave.mode === "afterDelay" ? `Auto Save: after ${this.autoSave.delay}s` : "Auto Save: on focus change")))
        .when(Boolean(diag), el => el.child(div().id("diagnostic").min_w(0).max_w(480).overflow_hidden().px(6).h(18).flex().items_center().rounded(3).cursor_pointer().text_color(err).hover(s => s.bg(t.hover)).on_click((_e, cx) => this.jumpToDiagnostic(cx)).child(diag.label)))
        .child(div().flex_1())
        .when(Boolean(this.img), el => el.when(Boolean(this.img.dims), el => el.child(div().child(`${this.img.dims.width} × ${this.img.dims.height}`))).child(div().child(sizeText(this.img.size))))
        .when(Boolean(this.facts), el => el.child(div().child(`${this.facts.lines.toLocaleString()} lines`)).child(div().child(this.facts.indent)).child(div().child("UTF-8")).child(div().child(this.facts.eol))));
  }
}
