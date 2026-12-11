// layouts/vscode.json's `side` row: the side panel (`panel`, Explorer / Source Control; it fills the row), the Image
// Viewer column (`image-panel`, px) and the Devices column (`device-panel`, px, vscode-device) side by side. The panel keeps one width, changed only by Herdr's own gutter between
// the panes and the row (within PANEL_MIN / PANEL_MAX, kept here, not in the layout); the row's px is always that width
// + the column's. The row has no gutter of its own (`resizable: false`, gap 0): Herdr's would squeeze the panel first
// and leave a frame of it before a fix. The 8 px between the two cards is a sash drawn by both mods (the Explorer's /
// Source Control's right 4 px, the column's left 4 px) that opens this mod's SideResize overlay, which sizes the column
// and the row in one handler (sashDrag): the panel slides as a block, unchanged, the panes taking the difference.
// The same goes for the sash left of the Devices column (beside the panel or the Image Viewer): it sizes that column.
// reconcileSide keeps the row fitted after everything else: a column shown or hidden (the tab bar's buttons, cmd-e, the
// Explorer's menu, a drop on the image button), a per-scope column width, the outer gutter (the row's px changed, the
// column's not: the panel's new width). The tab bar (always shown) runs it on every render and on a short timer. Pure
// rules, no Herdr imports, so node tests load it.
import { find, SIDE_ROW as SIDE } from "./drag.js";

export const PANEL = "panel", IMAGE = "image-panel", DEVICE = "device-panel";
// The px columns right of the panel, left to right, and the key each one's width goes by in `seen` / `missed`. A layout
// without one (an older vscode.json) just has fewer.
const COLUMNS = [[IMAGE, "img"], [DEVICE, "device"]];
// The panel's width when nothing remembers one (its old px in layouts/vscode.json), and its range.
export const PANEL_DEFAULT = 368, PANEL_MIN = 280, PANEL_MAX = 900;
// The panes' narrowest, against the row growing into them.
export const MAIN_MIN = 300;
const PANEL_RANGE = { min: PANEL_MIN, max: PANEL_MAX };
// How long a reconcile waits for its own commands to show in the layout before looking again.
const SETTLE_MS = 600;

const near = (a, b) => Math.abs(a - b) < 1;
const clamp = (v, n) => Math.round(Math.min(n?.max ?? Infinity, Math.max(n?.min ?? 0, v)));

// The widest the row may be in a work column `work` px wide: its `work-body` row less padding, gap and MAIN_MIN.
export function sideMax(tree, work) {
  const body = find(tree, "work-body");
  return Number.isFinite(work) ? work - 2 * (body?.padding ?? 0) - (body?.gap ?? 0) - MAIN_MIN : Infinity;
}

// The sash's press at window x left of column `id` (the Image Viewer's, or the Devices'): the rest of the row then
// (the panel and any other column, kept through the drag) and that column's width, or null while it is hidden.
export function sashStart(tree, x, id = IMAGE) {
  const side = find(tree, SIDE), column = find(tree, id);
  if (!side?.size?.px || !column?.size?.px || column.hidden) return null;
  return { x, id, p: side.size.px - (side.gap ?? 0) - column.size.px, img: column.size.px };
}

// The pointer at window x in a work column `work` px wide: the column's new width (dragging left widens it) within its
// min / max and the panes' MAIN_MIN, and the row's (the kept rest + the column): both commands, sent together.
export function sashDrag(tree, from, x, work) {
  const side = find(tree, SIDE), column = from && find(tree, from.id);
  if (!from || !side || !column) return [];
  const gap = side.gap ?? 0, room = sideMax(tree, work) - from.p - gap;
  const img = Math.max(column.min ?? 0, Math.min(clamp(from.img + from.x - x, column), Math.round(room)));
  return [["layout.resize", { id: from.id, px: img }], ["layout.resize", { id: SIDE, px: from.p + gap + img }]];
}

// The work column's width from the window's (`win`) and the layout: less the sidebar while it shows.
export function workWidth(tree, win) {
  const sidebar = find(tree, "sidebar");
  return win - (sidebar && !sidebar.hidden ? sidebar.size?.px ?? 0 : 0);
}

// `tree`: the shown layout; `seen`: what the last call left (null at first); `mem`: the panel's width kept while it is
// hidden (shared, outlives a restart); `at`: now (ms); `max`: the row's widest (sideMax). Returns { commands:
// [[name, args]], seen, mem, missed }: the layout commands to run, in order; `missed`: the last commands' result never
// showed in the layout ({ want, got }), else null.
export function reconcileSide(tree, seen, mem, at, max = Infinity) {
  const side = find(tree, SIDE), panel = find(tree, PANEL), image = find(tree, IMAGE);
  if (!side || !panel || !image) return { commands: [], seen, mem, missed: null };
  const cols = COLUMNS.map(([id, key]) => ({ id, key, node: find(tree, id) })).filter(c => c.node);
  const S = side.size?.px ?? 0, gap = side.gap ?? 0;
  const px = Object.fromEntries(cols.map(c => [c.key, c.node.size?.px ?? 0]));
  // Our last commands not landed yet: the layout still shows the state before them.
  // (A column's width counts only when we set it: a gutter drag may be moving it meanwhile.)
  const landed = !seen?.wait || (near(S, seen.side) && cols.every(c => !seen.set?.[c.key] || near(px[c.key], seen[c.key]))
    && Boolean(side.hidden) === seen.hidden);
  if (!landed && at < seen.wait) return { commands: [], seen, mem, missed: null };
  const widths = (o) => Object.fromEntries(cols.map(c => [c.key, o[c.key]]));
  const missed = landed ? null : { want: { side: seen.side, ...widths(seen), hidden: seen.hidden }, got: { side: S, ...px, hidden: Boolean(side.hidden) } };
  const now = { panel: !panel.hidden, ...Object.fromEntries(cols.map(c => [c.id, !c.node.hidden])) };
  const shown = cols.filter(c => now[c.id]);
  const steady = seen && !missed && seen.panel === now.panel && cols.every(c => seen.shown?.[c.id] === now[c.id]);
  const kept = shown.every(c => near(px[c.key], seen?.[c.key]));
  const fallback = mem ?? PANEL_DEFAULT;
  const cards = (n) => Math.max(0, n - 1) * gap;
  // The panel's width: at first sight what it shows (out of range: an older state, the remembered one); after the
  // outer gutter moved (the row's px changed, the columns' not), what it shows now; otherwise the kept one.
  const shows = S - shown.reduce((n, c) => n + px[c.key], 0) - cards(shown.length + 1);
  const outer = steady && now.panel && !near(S, seen.side) && kept;
  let p = !seen ? (now.panel && clamp(shows, PANEL_RANGE) === Math.round(shows) ? Math.round(shows) : fallback)
    : outer ? clamp(shows, PANEL_RANGE) : seen.p ?? fallback;
  const w = Object.fromEntries(cols.map(c => [c.key, clamp(px[c.key], c.node)]));
  // The columns alone: the outer gutter is the leftmost one's edge, so it follows the row.
  if (steady && !now.panel && shown.length && !near(S, seen.side) && kept) {
    const [first, ...rest] = shown;
    w[first.key] = clamp(S - rest.reduce((n, c) => n + w[c.key], 0) - cards(shown.length), first.node);
  }
  const width = () => (now.panel ? p : 0) + shown.reduce((n, c) => n + w[c.key], 0) + cards(shown.length + (now.panel ? 1 : 0));
  // Past the row's widest: the side that moved gives way (the panel on the outer gutter, else the columns: the ones just
  // shown or given their scope's width first, then the others from the right).
  let over = width() - Math.max(max, 0);
  if (over > 0) {
    if (outer || !shown.length) p = Math.max(PANEL_MIN, p - over);
    else {
      const moved = (c) => !seen?.shown?.[c.id] || !near(px[c.key], seen[c.key]);
      for (const c of [...shown.filter(moved), ...shown.filter(c => !moved(c)).reverse()]) {
        if (over <= 0) break;
        const to = Math.max(c.node.min ?? 0, w[c.key] - over);
        over -= w[c.key] - to;
        w[c.key] = to;
      }
    }
  }
  let target = width();
  const commands = [];
  // An older layout state kept the panel's px; as a px sibling it would no longer fill the row.
  if (panel.size?.px !== undefined) commands.push(["layout.resize", { id: PANEL, weight: 1 }]);
  const hidden = !now.panel && !shown.length;
  const set = {};
  if (hidden) target = S;
  else {
    if (!near(target, S)) commands.push(["layout.resize", { id: SIDE, px: target }]);
    for (const c of cols) {
      set[c.key] = !near(w[c.key], px[c.key]);
      if (set[c.key]) commands.push(["layout.resize", { id: c.id, px: w[c.key] }]);
    }
  }
  if (hidden !== Boolean(side.hidden)) commands.push([hidden ? "layout.hide" : "layout.show", { id: SIDE }]);
  return {
    commands,
    seen: { panel: now.panel, shown: Object.fromEntries(cols.map(c => [c.id, now[c.id]])), p, side: target, ...w, set, hidden,
      wait: commands.length ? at + SETTLE_MS : 0 },
    mem: seen?.panel && !now.panel ? p : mem,
    missed,
  };
}
