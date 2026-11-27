// The viewer's CSV/TSV preview (main.js), drawn and used like a spreadsheet: a row-number column, a row of column
// letters and the file's first row as a bold header, a cell grid, numbers aligned right.
//   Viewport: only what is on screen is built, so tens of thousands of rows or hundreds of columns stay quick (the app
//   cuts off a render that runs long). The grid is its own viewport on both axes (csv.js visibleColumns): one wheel
//   handler takes the wheel and trackpad, Shift+wheel sideways, and bars along the right and bottom edges drag; the row
//   numbers and the two header rows stay put. No scroll container inside: a GPUI scroll area that moves stops the
//   event, so a list scrolling down would swallow a diagonal swipe's sideways part.
//   Selection (selection.js): click a cell, drag or Shift+click a range, click row numbers, letters or the corner for
//   rows, columns or all; Ctrl/⌘+click or drag adds a separate range (cells, rows or columns) to the selection, which Shift
//   and a drag then extend only the last of; a plain click or arrow goes back to one range. Arrows move (Shift: extend),
//   Tab moves right, ⌘A selects all, ⌘C copies the ranges as TSV (several: side by side if they span the same rows, one
//   under the other if the same columns, else refused). Delete clears every range; paste, fill and the row and column
//   commands use the last range alone (the row and column commands refuse several).
//   Editing (not on a remote, read-only file): double-click, Enter, F2 or typing opens an input on the active cell;
//   Enter commits and moves down, Tab right, Esc cancels, leaving it commits. Delete/Backspace clear the range, ⌘V
//   pastes TSV from the active cell (over the whole selection when it is a larger multiple of what was copied: one
//   value fills it, a block repeats), ⌃D fills down and ⌘R / ⌃R right (⌘D is Herdr's split), ⌘Z/⌘⇧Z undo and redo. The viewer owns the text (`actions`, main.js). A toolbar
//   row above the grid says how to edit (or that the file is read-only).
//   Rows and columns: a right-click opens a menu (copy, paste, fill; insert rows above / below, insert copied rows,
//   duplicate, delete; the same for columns), ⌥⌘= inserts and ⌥⌘- deletes the selected rows (whole columns: columns).
//   The viewer rewrites the text (`reshape`, csv.js) and parses it again; one undo step. Rows go by the file rows the
//   selection shows, in a sorted or filtered view too (worked out again after); new rows never go above the header.
//   Freeze panes (toolbar, Freeze at <cell> / Unfreeze): the rows above and the columns left of the active cell stay
//   put while the rest scrolls (sheetview.js maps cells to the frozen and scrolled panes); the header row always does.
//   Sort: the mark at a header cell's right edge cycles ascending, descending and the file's order; the toolbar's
//   Sort ▲ / Sort ▼ sort by the active column, and Unsort goes back to the file's order. It is a view: the
//   file keeps its order, and selection, edits, copy and paste work in view rows mapped back to file rows (src).
//   Filter (toolbar): rows whose active column contains the typed text (case-insensitive), per column, all at once;
//   a chip per filtered column clears it, Esc in the input clears its own. A view too, mapped the same way.
//   Column widths: drag a column's right edge in the letters or header row (EDGE px either side, a col-resize cursor
//   there) to size it; a double-click there fits it back to its measured width. Kept per tab, over sheet.widths.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { columnLabel, isNumber, cellText, visibleColumns, clampX, scrollToShow, columnStarts, columnAt, toTsv, parseCsv, thumbOf, scrollAtTrack } from "./csv.js";
import { axisSpans, axisAt, axisEnd, sourceRow, viewRows } from "./sheetview.js";
import { selectCell, extendTo, selectRows, selectCols, selectAll, rectOf, rectsOf, rectCells, addRange, copyShape, unionRects, mergeSpans, moveBy, clampSel, pasteRange, fillPlan } from "./selection.js";

const ROW_H = 22, LETTERS_H = 20, BAR = 12, TOOLS_H = 26, SORT_W = 24;
// A column edge's grab zone either side of it, and the widths a drag keeps to.
const EDGE = 4, MIN_W = 30, MAX_W = 2000;
// The most cells one clear or paste writes (the viewer writes them a chunk of rows per tick), and one copy takes (read a
// few ms per tick): the app cuts off a long call.
const MAX_EDIT = 50000, MAX_COPY = 500000;
const MENU_W = 240, MENU_ROW = 22;
const ARROWS = { up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1] };

export class SheetGrid {
  // `actions` from the viewer: commit(edits, cx) -> whether it wrote them (edits [{ r, c, value }]), undo(cx), redo(cx).
  constructor(cx, actions) {
    this.handle = cx.focus_handle();
    this.actions = actions;
    this.x = 0; this.y = 0; this.width = 0; this.height = 0;  // the scroll, and the grid's size
    this.thumb = null; this.drag = null;                       // a bar or a selection being dragged
    this.widthOf = new Map(); this.resize = null;              // widths set by hand (column -> px), and one being dragged
    this.sel = selectCell(1, 0); this.edit = null; this.note = null; this.menu = null;  // menu: where the right-click menu is
    this.freeze = { rows: 1, cols: 0 };                        // rows and columns held in place (freezeAt)
    // The view's rows (sheetview.js): the sort and the filters (column -> text), and the order they give for the sheet
    // `viewOf` (null: every row in the file's own order).
    this.sort = null; this.filters = new Map();
    this.order = null; this.viewOf = null; this.viewKey = ""; this.viewToken = 0; this.pending = false;
    // The toolbar's filter input, for the active column (`filterCol`, following it while the input is not typed in).
    this.filterCol = 0; this.filterFocus = false;
    this.filterInput = InputState.new({ placeholder: "contains…" });
    this.filterInput.on("change", (_e, cx) => this.setFilter(this.filterCol, this.filterInput.value(), cx));
    this.filterInput.on("focus", () => { this.filterFocus = true; });
    this.filterInput.on("blur", () => { this.filterFocus = false; });
    this.filterInput.on("submit", () => this.handle.focus());
  }

  // A column's filter text ("" clears it).
  setFilter(c, text, cx) {
    if (text === (this.filters.get(c) ?? "")) return;
    if (text) this.filters.set(c, text); else this.filters.delete(c);
    if (c === this.filterCol && this.filterInput.value() !== text) this.filterInput.set_value(text);
    cx.notify();
  }

  // Selection, editing and copying work in view rows; the file is read and written at the rows they show.
  src(r) { return sourceRow(this.order, r); }
  value(r, c) { return this.sheet?.rows[this.src(r)]?.[c] ?? ""; }

  // Sorts by column c (dir 1 ascending, -1 descending; null: the file's order).
  sortBy(c, dir, cx) { this.sort = dir ? { c, dir } : null; cx.notify(); }
  // Header clicks on the sort mark: ascending, descending, then the file's order again.
  cycleSort(c, cx) { this.sortBy(c, this.sort?.c !== c ? 1 : this.sort.dir > 0 ? -1 : null, cx); }

  // Works the view's order out again for a new sheet, sort or filter: a slice now (a small file is done at once), the rest a
  // slice per tick. Until it lands, the last order stays on screen and edits wait (they would map to stale rows).
  // In-place edits keep the sheet, so an edited row stays where it is until the next sort.
  // It runs from render, and a spawned body runs at once in its caller's call up to its first await, where the app
  // refuses cx.notify(): the task waits a tick before anything else. (The app's script engine is far slower than node:
  // a few hundred rows already outlast the first slice.)
  refresh(sheet, key, cx) {
    this.viewOf = sheet; this.viewKey = key;
    const token = ++this.viewToken;
    if (!this.sort && !this.filters.size) { this.order = null; this.pending = false; return; }
    const it = viewRows(sheet.rows, { sort: this.sort, filters: [...this.filters] });
    const slice = () => { for (const until = Date.now() + 8; ;) { const s = it.next(); if (s.done) return s.value; if (Date.now() >= until) return null; } };
    const land = (order) => { this.order = order; this.pending = false; };
    const order = slice();
    if (order) return land(order);
    this.pending = true;
    cx.spawn(async cx => {
      for (;;) {
        await cx.sleep(1);
        if (token !== this.viewToken) return;
        const order = slice();
        if (order) { land(order); return cx.notify(); }
      }
    });
  }
  // Whether edits can go to the file now: not on a read-only file, nor while the view's rows are being worked out.
  writable() {
    if (this.readonly) this.note = "Read-only (remote)";
    else if (this.pending) this.note = "Updating rows… try again in a moment";
    return !this.readonly && !this.pending;
  }

  // The grid's two axes for sheetview.js: rows under the letters row, the first g.fr frozen (the header at least);
  // columns right of the row numbers, the first g.fc frozen.
  rowAxis() {
    const g = this.g;
    return { frozen: g.fr, start: i => i * ROW_H, base: LETTERS_H, scroll: this.y, end: g.topH + g.bodyH, at: o => Math.min(g.rows - 1, Math.floor(o / ROW_H)) };
  }
  colAxis() {
    const g = this.g;
    return { frozen: g.fc, start: i => g.starts[i], base: g.numW, scroll: this.x, end: g.numW + g.frozenW + g.view, at: o => columnAt(g.widths, o) };
  }

  // The cell under a point in the grid: r -1 is the letters row, c -1 the row-number column.
  hit(p) {
    if (!this.g || !p) return null;
    return { r: axisAt(p.y, this.rowAxis()), c: axisAt(p.x, this.colAxis()) };
  }

  // The column whose right edge is within EDGE px of a point in the letters or header row (the nearest), or null.
  edgeAt(p) {
    if (!this.g || !p || p.y < 0 || p.y >= LETTERS_H + ROW_H) return null;
    let best = null;
    for (const [c, x] of this.g.edges) if (Math.abs(p.x - x) <= EDGE && (best == null || Math.abs(p.x - x) < Math.abs(p.x - best[1]))) best = [c, x];
    return best?.[0] ?? null;
  }
  // A column's width by hand, held to [MIN_W, MAX_W]; null: back to its measured width.
  setWidth(c, w, cx) {
    if (w == null) { if (!this.widthOf.delete(c)) return; }
    else {
      w = Math.round(Math.max(MIN_W, Math.min(MAX_W, w)));
      if (this.widthOf.get(c) === w) return;
      this.widthOf.set(c, w);
    }
    cx.notify();
  }

  // Freezes the rows above and the columns left of the active cell (the header row always stays), as Excel's Freeze
  // Panes; unfreeze() goes back to the header row alone.
  freezeAt(cx) { const a = this.sel.active; this.freeze = { rows: Math.max(1, a.r), cols: a.c }; this.x = this.y = 0; cx.notify(); }
  unfreeze(cx) { this.freeze = { rows: 1, cols: 0 }; cx.notify(); }

  scroll(x, y, cx) {
    const g = this.g;
    x = clampX(x, g.total, g.view); y = clampX(y, g.tall, g.bodyH);
    if (x !== this.x || y !== this.y) { this.x = x; this.y = y; cx.notify(); }
  }

  // Scrolls just enough to show a cell (frozen ones always show).
  reveal({ r, c }) {
    const g = this.g;
    if (!g) return;
    if (r >= g.fr) this.y = clampX(scrollToShow((r - g.fr) * ROW_H, ROW_H, this.y, g.bodyH), g.tall, g.bodyH);
    if (c >= g.fc) this.x = clampX(scrollToShow(g.starts[c] - g.frozenW, g.widths[c], this.x, g.view), g.total, g.view);
  }

  mouseDown(e, cx) {
    // Where the sheet sits in the window: a drag's moves arrive at the viewer (pointerMove), in window coordinates.
    if (e.local_position) this.origin = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y };
    const h = this.hit(e.local_position), g = this.g;
    if (this.edit && h?.r === this.edit.r && h?.c === this.edit.c) return;  // a click in the input moves its caret
    this.handle.focus();
    this.note = null; this.menu = null;
    if (this.edit) this.finishEdit(true, cx);
    if (!h) return;
    const edge = this.edgeAt(e.local_position);
    if (edge != null) {
      if (e.click_count >= 2) return this.setWidth(edge, null, cx);
      this.resize = { c: edge, at: e.position.x, from: g.widths[edge] };
      return;
    }
    const shift = e.modifiers?.shift, add = e.modifiers?.platform || e.modifiers?.control;
    const put = (s) => (add ? addRange(this.sel, s) : shift && this.sel.more ? { ...s, more: this.sel.more } : s);  // Shift extends the last range only
    if (h.r === 0 && h.c >= 0 && e.local_position.x >= axisEnd(h.c, this.colAxis()) - SORT_W) return this.cycleSort(h.c, cx);
    if (h.r < 0 && h.c < 0) this.sel = selectAll(g.rows, g.cols);
    else if (h.r < 0) { const from = shift && !add ? this.sel.anchor.c : h.c; this.sel = put(selectCols(from, h.c, g.rows)); this.drag = { cols: from, more: this.sel.more }; }
    else if (h.c < 0) { const from = shift && !add ? this.sel.anchor.r : h.r; this.sel = put(selectRows(from, h.r, g.cols)); this.drag = { rows: from, more: this.sel.more }; }
    else if (e.click_count >= 2 && !add) return this.startEdit(h.r, h.c, null, cx);
    else { this.sel = add ? addRange(this.sel, selectCell(h.r, h.c)) : shift ? extendTo(this.sel, h.r, h.c) : selectCell(h.r, h.c); this.drag = { cells: true }; }
    cx.notify();
  }

  // A bar or selection drag goes on wherever the pointer is in the viewer, not only over the sheet: moves reach an
  // element only while it is hovered, and the bars sit on the sheet's edges, so a pointer drifting a few px past one
  // used to end the drag (the viewer passes its moves here, and its release or the pointer leaving it to pointerUp).
  pointerMove(e, cx) {
    const t = this.thumb, d = this.drag, z = this.resize;
    if (z) return this.setWidth(z.c, z.from + e.position.x - z.at, cx);
    if (t) return t.axis === "x" ? this.scroll(t.from + (e.position.x - t.at) * t.ratio, this.y, cx) : this.scroll(this.x, t.from + (e.position.y - t.at) * t.ratio, cx);
    const h = d && this.origin && this.hit({ x: e.position.x - this.origin.x, y: e.position.y - this.origin.y }), g = this.g;
    if (!h) return;
    const r = Math.max(0, h.r), c = Math.max(0, h.c);
    let next = d.cols != null ? selectCols(d.cols, c, g.rows) : d.rows != null ? selectRows(d.rows, r, g.cols) : extendTo(this.sel, r, c);
    if (d.more) next = { ...next, more: d.more };  // the ranges added before this drag stay
    if (JSON.stringify(next) !== JSON.stringify(this.sel)) { this.sel = next; cx.notify(); }
  }
  pointerUp() { this.thumb = null; this.drag = null; this.resize = null; }

  move(dr, dc, extend, cx) {
    this.sel = moveBy(this.sel, dr, dc, extend, this.g.rows, this.g.cols);
    this.reveal(extend ? this.sel.focus : this.sel.active);
    cx.notify();
  }

  keyDown(e, cx) {
    const m = e.modifiers ?? {}, cmd = m.platform || m.control, k = e.key;
    if (!this.g) return;
    this.note = null;
    if (this.edit) {
      if (k === "escape") this.finishEdit(false, cx);
      else if (k === "tab") this.commitAndMove(0, m.shift ? -1 : 1, cx);
      else if (k === "enter") this.commitAndMove(m.shift ? -1 : 1, 0, cx);
      else return;
      return cx.stop_propagation();
    }
    const a = this.sel.active, cols = this.wholeCols();
    if (this.menu) { this.menu = null; if (k === "escape") { cx.stop_propagation(); return cx.notify(); } }
    if (cmd && m.alt && (k === "=" || k === "+")) this.restructure(cols ? "colsLeft" : "rowsAbove", cx);
    else if (cmd && m.alt && k === "-") this.restructure(cols ? "deleteCols" : "deleteRows", cx);
    else if (cmd && k === "c") this.copy(cx);
    else if (cmd && k === "v") this.paste(cx);
    else if (cmd && k === "a") this.sel = selectAll(this.g.rows, this.g.cols);
    else if (cmd && (k === "d" || k === "r")) this.fill(k === "d", cx);
    else if (cmd && k === "z") m.shift ? this.actions.redo(cx) : this.actions.undo(cx);
    else if (cmd) return;
    else if (ARROWS[k]) this.move(...ARROWS[k], m.shift, cx);
    else if (k === "tab") this.move(0, m.shift ? -1 : 1, false, cx);
    else if (k === "enter" || k === "f2") this.startEdit(a.r, a.c, null, cx);
    else if (k === "delete" || k === "backspace") this.writeRange(rectsOf(this.sel), () => "", cx);
    else if (e.key_char && !/[\x00-\x1f\x7f]/.test(e.key_char) && !m.alt) this.startEdit(a.r, a.c, e.key_char, cx);
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // An input over the cell, holding its value (or the typed character that opened it). It keeps the file row it opened
  // on (`src`), so a view reordered meanwhile still writes there.
  startEdit(r, c, typed, cx) {
    if (!this.writable()) return cx.notify();
    const text = typed ?? this.value(r, c), state = InputState.new({ value: text });
    state.set_selected_range({ start: text.length, end: text.length });
    state.on("submit", (_e, cx) => this.commitAndMove(1, 0, cx));
    state.on("blur", (_e, cx) => this.finishEdit(true, cx));
    this.edit = { r, c, src: this.src(r), state };
    this.sel = selectCell(r, c);
    this.reveal({ r, c });
    state.focus();
    cx.notify();
  }

  commitAndMove(dr, dc, cx) {
    if (!this.edit) return;  // Enter reaches both the key handler and the input's submit: the first one wins
    this.finishEdit(true, cx);
    this.move(dr, dc, false, cx);
  }

  finishEdit(commit, cx) {
    const e = this.edit;
    if (!e) return;
    this.edit = null;
    if (commit && e.state.value() !== (this.sheet.rows[e.src]?.[e.c] ?? "") && !this.actions.commit([{ r: e.src, c: e.c, value: e.state.value() }], cx))
      this.note = "Not written: the sheet is still updating, try again";
    this.handle.focus();
    cx.timer.after(100, () => e.state.release());  // not from inside its own submit or blur handler
    cx.notify();
  }

  // Writes `valueAt(r, c)` into every cell of a view range, or of several (a clear, a paste; a cell in two is written
  // once), at the file rows it shows, within what one call can do.
  writeRange(q, valueAt, cx) {
    if (!this.writable()) return;
    const qs = [].concat(q);
    if (qs.reduce((n, x) => n + rectCells(x), 0) > MAX_EDIT) { this.note = "Too many cells to change at once here: use Edit"; return; }
    const edits = [], seen = new Set();
    for (const q of qs) for (let r = q.r0; r <= q.r1; r++) for (let c = q.c0; c <= q.c1; c++) {
      const v = valueAt(r, c), key = r * 65536 + c;
      if (v !== this.value(r, c) && !seen.has(key)) { edits.push({ r: this.src(r), c, value: v }); seen.add(key); }
    }
    if (edits.length) this.actions.commit(edits, cx);
  }

  // The ranges as TSV (selection.js copyShape: several go side by side or one under the other), read a few ms per tick
  // (a big range takes a moment), then onto the clipboard: the rows as the view shows them when it starts.
  copy(cx) {
    const qs = rectsOf(this.sel);
    if (qs.reduce((s, q) => s + rectCells(q), 0) > MAX_COPY) { this.note = "Too many cells to copy at once"; return; }
    const shape = copyShape(qs);
    if (!shape) { this.note = "Can't copy several ranges that share no rows or columns"; return; }
    const { rows, cols } = shape, n = rows.length * cols.length, lines = [], sheet = this.sheet, order = this.order;
    cx.spawn(async cx => {
      for (let i = 0; i < rows.length;) {
        for (const until = Date.now() + 8; i < rows.length && Date.now() < until; i++) {
          const src = sheet.rows[sourceRow(order, rows[i])];
          lines.push(toTsv([cols.map(c => src?.[c] ?? "")]));
        }
        if (i < rows.length) { this.note = `Copying… ${Math.round(i * 100 / rows.length)}%`; cx.notify(); await cx.sleep(1); }
      }
      cx.write_to_clipboard(lines.join("\n"));
      this.note = `Copied ${n.toLocaleString()} cell${n === 1 ? "" : "s"}`;
      cx.notify();
    });
  }

  // TSV from the clipboard, written from the active cell down and right (rows past the last one are left out), or over
  // the whole selection when it is a larger multiple of the block (selection.js pasteRange: one value fills it).
  paste(cx) {
    const text = cx.read_from_clipboard();
    if (!text) return;
    const block = parseCsv(text.replace(/\r?\n$/, ""), "\t"), g = this.g;
    const width = block.reduce((m, r) => Math.max(m, r.length), 0);
    if (!block.length || !width) return;
    const p = pasteRange(rectOf(this.sel), this.sel.active, block.length, width), q = { ...p, r1: Math.min(g.rows - 1, p.r1) };
    this.writeRange(q, (r, c) => block[(r - q.r0) % block.length]?.[(c - q.c0) % width] ?? "", cx);
    this.sel = extendTo(selectCell(q.r0, q.c0), q.r1, q.c1);
  }

  // Fill down (⌃D) or right (⌘R / ⌃R): selection.js fillPlan's row or column copied over the rest of the range.
  fill(down, cx) {
    const plan = fillPlan(rectOf(this.sel), down);
    if (plan) this.writeRange(plan.q, (r, c) => (down ? this.value(plan.from, c) : this.value(r, plan.from)), cx);
  }

  // Whether the selection is whole columns (from the letters, not everything): row and column commands then act on its
  // columns; otherwise on its rows (a cell range: both, from the menu).
  wholeCols() { const q = rectOf(this.sel), g = this.g; return q.r0 === 0 && q.r1 === g.rows - 1 && !(q.c0 === 0 && q.c1 === g.cols - 1); }
  wholeRows() { const q = rectOf(this.sel); return q.c0 === 0 && q.c1 === this.g.cols - 1; }
  // The file rows a view range shows, past the header row.
  fileRows(q) { const out = []; for (let r = Math.max(1, q.r0); r <= q.r1; r++) out.push(this.src(r)); return out; }

  // A right-click: the cell, row or column under it is selected unless the selection holds it already (as in a
  // spreadsheet), and the menu opens there.
  contextMenu(e, cx) {
    const h = this.hit(e.local_position), g = this.g;
    if (!h) return;
    this.handle.focus();
    if (this.edit) this.finishEdit(true, cx);
    const q = rectOf(this.sel), r = Math.max(0, h.r), c = Math.max(0, h.c), inRows = r >= q.r0 && r <= q.r1, inCols = c >= q.c0 && c <= q.c1;
    const inside = h.r < 0 ? this.wholeCols() && inCols : h.c < 0 ? this.wholeRows() && inRows
      : rectsOf(this.sel).some(x => r >= x.r0 && r <= x.r1 && c >= x.c0 && c <= x.c1);
    if (!inside) this.sel = h.r < 0 && h.c < 0 ? selectAll(g.rows, g.cols) : h.r < 0 ? selectCols(c, c, g.rows) : h.c < 0 ? selectRows(r, r, g.cols) : selectCell(r, c);
    this.menu = { x: e.local_position.x, y: e.local_position.y };
    cx.notify();
  }
  // The menu's commands for the selection, [command, label, keys] (null: a line between groups): rows unless whole
  // columns are selected, columns unless whole rows are.
  menuItems() {
    const q = rectOf(this.sel), n = this.fileRows(q).length, k = q.c1 - q.c0 + 1, colKeys = this.wholeCols();
    const rows = (x) => `${Math.max(1, x)} row${x > 1 ? "s" : ""}`, cols = `${k} column${k > 1 ? "s" : ""}`;
    const items = [["copy", "Copy", "⌘C"], ["paste", "Paste", "⌘V"], ["fillDown", "Fill down", "⌃D"], ["fillRight", "Fill right", "⌘R"]];
    if (!colKeys) items.push(null, ["rowsAbove", `Insert ${rows(n)} above`, "⌥⌘="], ["rowsBelow", `Insert ${rows(n)} below`, ""],
      ["pasteRows", "Insert copied rows above", ""], ...(n ? [["copyRows", `Duplicate ${rows(n)}`, ""], ["deleteRows", `Delete ${rows(n)}`, "⌥⌘-"]] : []));
    if (!this.wholeRows()) items.push(null, ["colsLeft", `Insert ${cols} left`, colKeys ? "⌥⌘=" : ""], ["colsRight", `Insert ${cols} right`, ""],
      ["copyCols", `Duplicate ${cols}`, ""], ["deleteCols", `Delete ${cols}`, colKeys ? "⌥⌘-" : ""]);
    return items;
  }
  runMenu(what, cx) {
    this.menu = null;
    if (what === "copy") this.copy(cx);
    else if (what === "paste") this.paste(cx);
    else if (what === "fillDown" || what === "fillRight") this.fill(what === "fillDown", cx);
    else this.restructure(what, cx);
    cx.notify();
  }

  // A row or column command (`what`, a menu command) on the selection, through the viewer's csv.js reshape: rows by
  // the file rows the selection shows (in a sorted or filtered view too, whose rows are worked out again after), new
  // rows never above the header; columns in every row, the header too.
  restructure(what, cx) {
    if (!this.writable()) return cx.notify();
    if (this.sel.more) { this.note = "Not for several ranges: select one"; return cx.notify(); }
    const q = rectOf(this.sel), rows = this.fileRows(q), k = q.c1 - q.c0 + 1, cols = this.g.cols;
    const below = rows.reduce((m, r) => Math.max(m, r + 1), 1), top = rows.reduce((m, r) => Math.min(m, r), below), n = Math.max(1, rows.length);
    const blank = () => Array.from({ length: n }, () => new Array(cols).fill(""));
    const at = what === "rowsAbove" || what === "pasteRows" ? top : below;
    let op;
    if (what === "rowsAbove" || what === "rowsBelow") op = { insertRows: at, values: blank() };
    else if (what === "copyRows") op = rows.length && { insertRows: at, copy: rows };
    else if (what === "deleteRows") op = rows.length && { deleteRows: rows };
    else if (what === "pasteRows") { const t = cx.read_from_clipboard(); op = t && { insertRows: at, values: parseCsv(t.replace(/\r?\n$/, ""), "\t") }; }
    else if (what === "colsLeft") op = { insertCols: q.c0, count: k };
    else if (what === "colsRight") op = { insertCols: q.c1 + 1, count: k };
    else if (what === "copyCols") op = { insertCols: q.c1 + 1, count: k, copy: q.c0 };
    else if (what === "deleteCols") op = { deleteCols: q.c0, count: k };
    if (!op) return;
    if ((op.values ?? op.copy ?? []).length * cols > MAX_EDIT) { this.note = "Too many rows to insert at once"; return cx.notify(); }
    if (!this.actions.reshape(op, cx)) { this.note = "Not changed: the sheet is still updating, try again"; return cx.notify(); }
    if (op.insertCols != null) this.shiftCols(op.insertCols, k);
    else if (op.deleteCols != null) this.shiftCols(q.c0, -k);
    // Without a view, the new rows (inserted below or copied) are selected, as a spreadsheet does.
    else if (!this.order && (what === "rowsBelow" || what === "copyRows")) this.sel = selectRows(at, at + n - 1, cols);
    cx.notify();
  }

  // Column-keyed view state (widths set by hand, filters, the sort) follows `count` columns inserted (or deleted, < 0)
  // at `at`.
  shiftCols(at, count) {
    const to = (c) => (c < at ? c : c < at - count ? null : c + count);
    const remap = (m) => new Map([...m].flatMap(([c, v]) => (to(c) == null ? [] : [[to(c), v]])));
    this.widthOf = remap(this.widthOf); this.filters = remap(this.filters);
    if (this.sort) this.sort = to(this.sort.c) == null ? null : { ...this.sort, c: to(this.sort.c) };
    this.filterCol = -1;  // the filter input picks its column's text up again
  }

  // `sheet` is csv.js sheetOf's; `c` the colors { bg, fg, grid, head, dim, accent, hover }; `readonly` blocks editing.
  render(sheet, c, readonly, cx) {
    this.sheet = sheet; this.readonly = readonly;
    const key = JSON.stringify([this.sort, [...this.filters]]);
    if (sheet !== this.viewOf || key !== this.viewKey) this.refresh(sheet, key, cx);
    // View rows: the header and the data rows in the view's order.
    const rows = this.order ? this.order.length + 1 : sheet.rows.length, widths = this.widthOf.size ? sheet.widths.map((w, i) => this.widthOf.get(i) ?? w) : sheet.widths, starts = columnStarts(widths), H = this.height || 900, W = this.width || 1600;
    const numW = Math.max(40, String(sheet.rows.length).length * 8 + 16);
    // The frozen panes, held to at most half the grid each way so there is always room to scroll.
    let fr = Math.max(1, Math.min(this.freeze.rows, rows)), fc = Math.max(0, Math.min(this.freeze.cols, sheet.cols - 1));
    while (fr > 1 && (fr + 1) * ROW_H > H / 2) fr--;
    while (fc > 0 && starts[fc] > (W - numW) / 2) fc--;
    const topH = LETTERS_H + fr * ROW_H, frozenW = starts[fc], total = starts[widths.length] - frozenW;
    // Each bar takes a BAR-wide gutter of its own when there is something to scroll, so its track never covers cells.
    const tall = (rows - fr) * ROW_H, hasY = tall > H - topH;
    const view = Math.max(0, W - numW - frozenW - (hasY ? BAR : 0)), hasX = total > view;
    const bodyH = Math.max(0, H - topH - (hasX ? BAR : 0));
    this.x = clampX(this.x, total, view); this.y = clampX(this.y, tall, bodyH);
    this.g = { numW, view, total, tall, bodyH, starts, widths, rows, cols: sheet.cols, fr, fc, topH, frozenW };
    this.sel = clampSel(this.sel, rows, sheet.cols);
    if (this.edit && (this.edit.r >= rows || this.edit.c >= sheet.cols)) this.edit = null;
    // The scrolled columns on screen, past the frozen ones (csv.js visibleColumns over the whole row, from their start).
    const { first, end, shift } = visibleColumns(widths, frozenW + this.x, view), cols = [], fixed = [];
    for (let col = first; col < end; col++) cols.push(col);
    for (let col = 0; col < fc; col++) fixed.push(col);
    const r0 = fr + Math.floor(this.y / ROW_H), r1 = Math.min(rows, fr + Math.ceil((this.y + bodyH) / ROW_H));
    // A render is a handful of calls per cell, every frame a scroll moves: cells are kept to the fewest (the vertical
    // grid lines are drawn once per column below, not per cell; the row's width keeps cells from shrinking).
    const cell = (text, w) => div().w(w).px(6).truncate().child(text);
    const shownW = starts[end] - starts[first];
    // One grid line: its number, the frozen columns, then the scrolled ones on screen, cut at the viewport's edges. The
    // line height is a px string: a bare number is a multiplier of the font size.
    const row = (h, label, cellAt) => h_flex().h(h).flex_none().overflow_hidden().line_height(`${h - 1}px`).border_b(1).border_color(c.grid)
      .child(cell(label, numW).flex_none().bg(c.head).text_color(c.dim).text_right())
      .when(fc > 0, el => el.child(h_flex().w(frozenW).flex_none().h_full().overflow_hidden().children(fixed.map(cellAt))))
      .child(div().flex_1().min_w(0).h_full().overflow_hidden().child(h_flex().w(shownW).h_full().relative().left(-shift).children(cols.map(cellAt))));
    // A view row's cells, from the file row it shows (numbered as in the file).
    const values = (src) => (col) => {
      const v = sheet.rows[src]?.[col] ?? "", el = cell(/[\r\n]/.test(v) ? cellText(v) : v, widths[col]);
      return isNumber(v) ? el.text_right() : el;
    };
    const line = (r) => { const src = this.src(r); return row(ROW_H, String(src + 1), values(src)); };
    const frozen = [], lines = [];
    for (let r = 1; r < fr; r++) frozen.push(line(r));
    for (let r = r0; r < r1; r++) lines.push(line(r));
    // A header cell with its sort mark at the right edge (a click there sorts: mouseDown): ▲ / ▼ on the sorted column.
    const head = (col) => {
      const dir = this.sort?.c === col ? this.sort.dir : 0;
      return h_flex().w(widths[col]).h_full().pl(6).bg(c.head).font_bold()
        .child(div().flex_1().min_w(0).truncate().child(cellText(sheet.rows[0]?.[col] ?? "")))
        .child(div().w(SORT_W).flex_none().h_full().flex().items_center().justify_center().border_l(1).border_color(c.grid)
          .text_size(11).text_color(dir ? c.accent : c.dim).child(dir > 0 ? "▲" : dir < 0 ? "▼" : "↕"));
    };
    const split = numW + frozenW;
    // Each column's right edge on screen [col, x] (edgeAt grabs them), and a grid line just left of each.
    const edges = this.g.edges = [...fixed.map(col => [col, numW + starts[col + 1]]), ...cols.map(col => [col, split + starts[col + 1] - frozenW - this.x])]
      .filter(([, x]) => x <= split + view);
    const gridLines = [numW - 1, ...edges.map(([, x]) => x - 1)].map(x => div().absolute().top(0).bottom(0).left(x).w(1).bg(c.grid));
    const grips = edges.map(([, x]) => div().absolute().top(0).left(x - EDGE).w(2 * EDGE).h(LETTERS_H + ROW_H).cursor_col_resize());
    // Lines along the frozen panes' edges past the header row, as a spreadsheet draws them.
    if (fc > 0) gridLines.push(div().absolute().top(0).bottom(0).left(split - 1).w(1).bg(c.dim));
    if (fr > 1) gridLines.push(div().absolute().left(0).right(0).top(topH - 1).h(1).bg(c.dim));
    // Where a cell span shows on screen: a box per pane it reaches (sheetview.js axisSpans), none when off screen.
    const box = (ra, rb, ca, cb) => {
      const ys = axisSpans(ra, rb, this.rowAxis()), xs = axisSpans(ca, cb, this.colAxis());
      return ys.flatMap(([top, bottom]) => xs.map(([left, right]) => ({ top, bottom, left, w: right - left })));
    };
    const a = this.sel.active;
    // Each selected range's whole rows and columns, faintly tinted under it so its rows and columns read at a glance.
    const band = b => div().absolute().left(b.left).top(b.top).w(b.w).h(b.bottom - b.top).bg(c.accent).opacity(0.04);
    // Translucent layers must not stack: the bands go by merged row and column spans, the fill by non-overlapping rectangles.
    const all = rectsOf(this.sel);
    const marks = [
      ...mergeSpans(all.filter(q => q.r1 - q.r0 < rows - 1).map(q => [q.r0, q.r1])).flatMap(([a, b]) => box(a, b, 0, sheet.cols - 1).map(band)),     // none for whole columns
      ...mergeSpans(all.filter(q => q.c1 - q.c0 < sheet.cols - 1).map(q => [q.c0, q.c1])).flatMap(([a, b]) => box(0, rows - 1, a, b).map(band)),     // nor whole rows
      ...unionRects(all).flatMap(q => box(q.r0, q.r1, q.c0, q.c1)).map(b => div().absolute().left(b.left).top(b.top).w(b.w).h(b.bottom - b.top).bg(c.accent).opacity(0.18)),
      ...box(a.r, a.r, a.c, a.c).map(b => div().absolute().left(b.left).top(b.top).w(b.w).h(b.bottom - b.top).border_2().border_color(c.accent)),
    ];
    const at = this.edit && box(this.edit.r, this.edit.r, this.edit.c, this.edit.c)[0];
    // A bar: a track in its gutter with the thumb inside (csv.js thumbOf). A press on the thumb drags it; on the track it
    // first jumps so the thumb's middle is under the pointer (scrollAtTrack), then drags on from there.
    const tx = hasX ? thumbOf(view, view, total, this.x) : null, ty = hasY ? thumbOf(bodyH, bodyH, tall, this.y) : null;
    const press = (axis, t, track, seen, whole, onTrack) => (e, cx) => {
      cx.stop_propagation();
      const p = axis === "x" ? e.position.x : e.position.y;
      if (onTrack && e.local_position) {
        const to = scrollAtTrack(axis === "x" ? e.local_position.x : e.local_position.y, track, seen, whole);
        axis === "x" ? this.scroll(to, this.y, cx) : this.scroll(this.x, to, cx);
      }
      this.thumb = { axis, at: p, from: axis === "x" ? this.x : this.y, ratio: t.ratio };
    };
    const bar = (axis) => {
      const x = axis === "x", t = x ? tx : ty, track = x ? view : bodyH, seen = track, whole = x ? total : tall;
      const knob = div().id(`csv-thumb-${axis}`).absolute().rounded(3).bg(c.dim).opacity(0.5)
        .on_mouse_down("left", press(axis, t, track, seen, whole, false));
      return div().id(`csv-track-${axis}`).absolute().bg(c.bg)
        .when(x, el => el.left(split).bottom(0).w(view).h(BAR).child(knob.left(t.at).top(2).w(t.len).h(BAR - 4)))
        .when(!x, el => el.top(topH).right(0).w(BAR).h(bodyH).child(knob.top(t.at).left(2).h(t.len).w(BAR - 4)))
        .on_mouse_down("left", press(axis, t, track, seen, whole, true));
    };
    // The sheet's own toolbar above the grid, outside its key handler (an input there types into itself, not the grid),
    // with ghost buttons as the viewer's.
    const tool = (id, label, onClick, on = false) => div().id(id).flex_none().px(7).h(20).flex().items_center().rounded(4).cursor_pointer()
      .text_color(on ? c.accent : c.fg).hover(s => s.bg(c.hover ?? c.grid)).on_click((_e, cx) => onClick(cx)).child(label);
    // Filter: the input filters the active column (it follows the selection while not typed in; Esc clears it); each
    // filtered column shows as a chip that clears it, then how many rows show.
    if (!this.filterFocus && this.filterCol !== a.c) { this.filterCol = a.c; this.filterInput.set_value(this.filters.get(a.c) ?? ""); }
    const filtered = [...this.filters].sort(([x], [y]) => x - y);
    const tools = h_flex().h(TOOLS_H).flex_none().px(10).gap(8).items_center().bg(c.head).border_b(1).border_color(c.grid)
      .text_size(11.5).text_color(c.dim)
      .child(div().flex_none().child(`Filter ${columnLabel(this.filterCol)}`))
      .child(div().id("csv-filter").flex_none().w(150)
        .on_key_down((e, cx) => { if (e.key === "escape") { this.setFilter(this.filterCol, "", cx); this.handle.focus(); cx.stop_propagation(); } })
        .child(Input.new(this.filterInput).h(20).px(5).rounded(4).bg(c.bg).border(1).border_color(this.filterFocus ? c.accent : c.grid)
          .text_size(11.5).text_color(c.fg)))
      .children(filtered.map(([col, text]) => tool(`csv-unfilter-${col}`, `${columnLabel(col)} ⊃ “${text}” ×`, cx => this.setFilter(col, "", cx))))
      .when(filtered.length > 0, el => el.child(div().flex_none().child(`${(rows - 1).toLocaleString()} of ${(sheet.rows.length - 1).toLocaleString()} rows`)))
      .child(div().flex_1().min_w(0).truncate().text_right().child(readonly ? "Read-only (remote)" : "Double-click, Enter or type to edit a cell; right-click for rows and columns"))
      .when(this.pending, el => el.child(div().flex_none().child("Updating rows…")))
      .child(tool("csv-sort-up", "Sort ▲", cx => this.sortBy(a.c, 1, cx), this.sort?.c === a.c && this.sort.dir > 0))
      .child(tool("csv-sort-down", "Sort ▼", cx => this.sortBy(a.c, -1, cx), this.sort?.c === a.c && this.sort.dir < 0))
      .when(Boolean(this.sort), el => el.child(tool("csv-unsort", `Unsort ${columnLabel(this.sort.c)}`, cx => this.sortBy(0, null, cx))))
      .child(tool("csv-freeze", `Freeze at ${columnLabel(a.c)}${this.src(a.r) + 1}`, cx => this.freezeAt(cx)))
      .when(this.freeze.rows > 1 || this.freeze.cols > 0, el => el.child(tool("csv-unfreeze", "Unfreeze", cx => this.unfreeze(cx))));
    return v_flex().flex_1().min_h(0).child(tools).child(div().id("csv-sheet").track_focus(this.handle).relative().flex_1().min_h(0).overflow_hidden().flex().flex_col()
      .bg(c.bg).text_color(c.fg).text_size(12.5)
      .on_size_change((size, cx) => { if (size.width !== this.width || size.height !== this.height) { this.width = size.width; this.height = size.height; cx.notify(); } })
      .on_scroll_wheel((e, cx) => {
        const d = e.delta_lines ? { x: e.delta_lines.x * 40, y: e.delta_lines.y * ROW_H * 3 } : e.delta;
        if (e.modifiers?.shift && !d.x) this.scroll(this.x - d.y, this.y, cx);
        else this.scroll(this.x - d.x, this.y - d.y, cx);
      })
      .on_mouse_down("left", (e, cx) => this.mouseDown(e, cx))
      .on_mouse_down("right", (e, cx) => this.contextMenu(e, cx))
      .on_key_down((e, cx) => this.keyDown(e, cx))
      .child(row(LETTERS_H, "", col => cell(columnLabel(col), widths[col]).bg(c.head).text_color(this.filters.has(col) ? c.accent : c.dim).text_center()))
      .child(row(ROW_H, "1", head))
      .children(frozen)
      .child(div().flex_1().min_h(0).overflow_hidden().child(v_flex().relative().top(-(this.y % ROW_H)).children(lines)))
      .children(gridLines)
      .children(grips)
      .children(marks)
      .when(Boolean(at), el => el.child(Input.new(this.edit.state).absolute().left(at.left).top(at.top).w(Math.max(at.w, 120)).h(ROW_H)
        .px(5).bg(c.bg).border_2().border_color(c.accent).text_size(12.5).text_color(c.fg)))
      .when(Boolean(this.note), el => el.child(div().absolute().left(numW + 8).bottom(BAR + 2).px(8).py(2).rounded(4).bg(c.head)
        .text_size(11.5).text_color(c.dim).child(this.note ?? "")))
      .when(Boolean(tx) && this.width > 0, el => el.child(bar("x")))
      .when(Boolean(ty) && this.height > 0, el => el.child(bar("y")))
      .when(Boolean(this.menu), el => el.child(this.renderMenu(c, W, H))));
  }

  // The right-click menu at its spot, kept inside the grid; a press on an item runs it (and stops there, so the grid
  // under it neither selects nor closes it first).
  renderMenu(c, W, H) {
    const items = this.menuItems(), h = items.reduce((s, it) => s + (it ? MENU_ROW : 9), 8);
    return div().id("csv-menu").absolute().left(Math.max(0, Math.min(this.menu.x, W - MENU_W))).top(Math.max(0, Math.min(this.menu.y, H - h)))
      .w(MENU_W).py(4).rounded(6).bg(c.head).border(1).border_color(c.grid).text_size(12).text_color(c.fg)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(items.map(it => (it
        ? h_flex().id(`csv-menu-${it[0]}`).h(MENU_ROW).px(10).items_center().justify_between().cursor_pointer().hover(s => s.bg(c.hover ?? c.grid))
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.runMenu(it[0], cx); })
          .child(it[1]).child(div().text_color(c.dim).child(it[2]))
        : div().h(1).my(4).bg(c.grid))));
  }
}
