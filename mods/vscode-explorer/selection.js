// Pure selection state for the Explorer tree: { items: Set<string>, focus: string | null, anchor: string | null }.
// Paths are tree-relative (`row.path`).
import { within } from "./paths.js";

export const emptySel = () => ({ items: new Set(), focus: null, anchor: null });

export const selectOne = (path) => ({
  items: new Set(path ? [path] : []),
  focus: path ?? null,
  anchor: path ?? null,
});

export function toggleOne(sel, path) {
  const items = new Set(sel.items);
  if (items.has(path)) items.delete(path);
  else items.add(path);
  return { items, focus: path, anchor: path };
}

export function selectRange(sel, rows, targetPath, { add = false } = {}) {
  const b = rows.findIndex(r => r.path === targetPath);
  if (b < 0) return sel;
  const has = (p) => p != null && rows.some(r => r.path === p);
  const anchorPath = has(sel.anchor) ? sel.anchor : has(sel.focus) ? sel.focus : targetPath;
  const a = rows.findIndex(r => r.path === anchorPath);
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  const items = add ? new Set(sel.items) : new Set();
  for (let i = lo; i <= hi; i++) items.add(rows[i].path);
  return { items, focus: targetPath, anchor: anchorPath };
}

export function extendStep(sel, rows, dir) {
  if (!rows.length) return sel;
  const i = rows.findIndex(r => r.path === sel.focus);
  if (i < 0) return selectOne(rows[0].path);
  const next = Math.max(0, Math.min(rows.length - 1, i + (dir === "up" ? -1 : 1)));
  return selectRange(sel, rows, rows[next].path);
}

export function selectAll(sel, rows) {
  if (!rows.length) return emptySel();
  const focus = sel.focus && rows.some(r => r.path === sel.focus) ? sel.focus : rows[0].path;
  return { items: new Set(rows.map(r => r.path)), focus, anchor: rows[0].path };
}

export function pruneBelow(sel, folderPath) {
  const below = (p) => p != null && p !== folderPath && within(p, folderPath);
  const items = new Set([...sel.items].filter(p => !below(p)));
  return {
    items,
    focus: below(sel.focus) ? folderPath : sel.focus,
    anchor: below(sel.anchor) ? folderPath : sel.anchor,
  };
}

export const selectedRows = (sel, rows) => rows.filter(r => sel.items.has(r.path));

export function topLevelRows(picked) {
  const dirs = picked.filter(r => r.dir);
  return picked.filter(r => !dirs.some(d => r.path !== d.path && within(r.path, d.path)));
}
