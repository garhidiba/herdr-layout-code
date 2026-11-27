// node --test mods/vscode-viewer/test/selection.test.mjs
// The CSV sheet's selection rules (selection.js).
import test from "node:test";
import assert from "node:assert/strict";
import { selectCell, extendTo, selectRows, selectCols, selectAll, rectOf, rectsOf, rectCells, addRange, copyShape, unionRects, mergeSpans, moveBy, clampSel, pasteRange, fillPlan } from "../selection.js";

test("a click selects one cell, which is also the active one", () => {
  const s = selectCell(3, 2);
  assert.deepEqual(rectOf(s), { r0: 3, r1: 3, c0: 2, c1: 2 });
  assert.deepEqual(s.active, { r: 3, c: 2 });
});

test("Shift+click or a drag spans a rectangle from the anchor, in any direction, keeping the active cell", () => {
  const s = extendTo(selectCell(5, 4), 2, 1);
  assert.deepEqual(rectOf(s), { r0: 2, r1: 5, c0: 1, c1: 4 });
  assert.deepEqual(s.active, { r: 5, c: 4 });
  assert.equal(rectCells(rectOf(s)), 16);
});

test("row numbers select whole rows, letters whole columns, the corner everything", () => {
  assert.deepEqual(rectOf(selectRows(4, 2, 5)), { r0: 2, r1: 4, c0: 0, c1: 4 });
  assert.deepEqual(rectOf(selectCols(1, 3, 10)), { r0: 0, r1: 9, c0: 1, c1: 3 });
  assert.deepEqual(rectOf(selectAll(10, 5)), { r0: 0, r1: 9, c0: 0, c1: 4 });
  assert.deepEqual(selectRows(4, 2, 5).active, { r: 4, c: 0 });
});

test("arrows move the active cell and collapse the range; Shift+arrows move the focus; both stay in the sheet", () => {
  const s = extendTo(selectCell(1, 1), 3, 3);
  assert.deepEqual(rectOf(moveBy(s, 1, 0, false, 10, 10)), { r0: 2, r1: 2, c0: 1, c1: 1 }, "from the active cell");
  assert.deepEqual(rectOf(moveBy(s, 0, 1, true, 10, 10)), { r0: 1, r1: 3, c0: 1, c1: 4 });
  assert.deepEqual(rectOf(moveBy(s, -1, -1, true, 10, 10)), { r0: 1, r1: 2, c0: 1, c1: 2 }, "shrinks back toward the anchor");
  assert.deepEqual(moveBy(selectCell(0, 0), -1, -1, false, 10, 10).active, { r: 0, c: 0 });
  assert.deepEqual(moveBy(selectCell(9, 9), 1, 1, false, 10, 10).active, { r: 9, c: 9 });
});

test("a selection is held to a sheet that shrank", () => {
  assert.deepEqual(rectOf(clampSel(extendTo(selectCell(2, 2), 8, 8), 5, 4)), { r0: 2, r1: 4, c0: 2, c1: 3 });
});

test("a pasted cell fills a larger selection; a block tiles one that is a whole multiple of it", () => {
  const q = { r0: 2, r1: 5, c0: 1, c1: 2 }, a = { r: 2, c: 1 };
  assert.deepEqual(pasteRange(q, a, 1, 1), q, "one value: the whole selection");
  assert.deepEqual(pasteRange(q, a, 2, 2), q, "2 x 2 into 4 x 2: repeated twice down");
  assert.deepEqual(pasteRange(q, a, 1, 2), q, "a copied row into four rows");
  assert.deepEqual(pasteRange(q, a, 3, 2), { r0: 2, r1: 4, c0: 1, c1: 2 }, "not a multiple: the block from the active cell");
  assert.deepEqual(pasteRange({ r0: 2, r1: 2, c0: 1, c1: 1 }, a, 2, 3), { r0: 2, r1: 3, c0: 1, c1: 3 }, "one cell selected: the block's size");
});

test("fill down copies the first row over the rest, fill right the first column; one row deep takes the one above", () => {
  assert.deepEqual(fillPlan({ r0: 2, r1: 5, c0: 0, c1: 1 }, true), { from: 2, q: { r0: 3, r1: 5, c0: 0, c1: 1 } });
  assert.deepEqual(fillPlan({ r0: 4, r1: 4, c0: 0, c1: 1 }, true), { from: 3, q: { r0: 4, r1: 4, c0: 0, c1: 1 } });
  assert.deepEqual(fillPlan({ r0: 1, r1: 3, c0: 2, c1: 4 }, false), { from: 2, q: { r0: 1, r1: 3, c0: 3, c1: 4 } });
  assert.deepEqual(fillPlan({ r0: 1, r1: 3, c0: 2, c1: 2 }, false), { from: 1, q: { r0: 1, r1: 3, c0: 2, c1: 2 } });
  assert.equal(fillPlan({ r0: 1, r1: 3, c0: 0, c1: 0 }, false), null, "nothing left of column A");
});

test("fill down leaves the header row alone: a whole column fills from its first data row, row 1 alone has nothing above", () => {
  assert.deepEqual(fillPlan({ r0: 0, r1: 9, c0: 1, c1: 1 }, true), { from: 1, q: { r0: 2, r1: 9, c0: 1, c1: 1 } });
  assert.equal(fillPlan({ r0: 1, r1: 1, c0: 0, c1: 0 }, true), null);
  assert.equal(fillPlan({ r0: 0, r1: 0, c0: 0, c1: 3 }, true), null);
});

test("adding a range keeps the earlier ones, makes the new cell active, and Shift/drag extend only it", () => {
  const s = addRange(extendTo(selectCell(1, 1), 2, 2), selectCell(5, 4));
  assert.deepEqual(rectsOf(s), [{ r0: 1, r1: 2, c0: 1, c1: 2 }, { r0: 5, r1: 5, c0: 4, c1: 4 }]);
  assert.deepEqual(s.active, { r: 5, c: 4 });
  assert.deepEqual(rectsOf(extendTo(s, 7, 6)), [{ r0: 1, r1: 2, c0: 1, c1: 2 }, { r0: 5, r1: 7, c0: 4, c1: 6 }]);
  assert.equal(rectsOf(moveBy(s, 1, 0, true, 10, 10)).length, 2, "Shift+arrow keeps the others");
});

test("a plain click, arrow, row or column selection goes back to one range", () => {
  const s = addRange(selectCell(1, 1), selectCell(5, 4));
  assert.equal(rectsOf(selectCell(2, 2)).length, 1);
  assert.equal(rectsOf(moveBy(s, 1, 0, false, 10, 10)).length, 1);
  assert.equal(rectsOf(selectRows(1, 2, 5)).length, 1);
  assert.equal(rectsOf(selectAll(10, 5)).length, 1);
});

test("clampSel holds every added range inside a shrunk sheet", () => {
  const s = clampSel(addRange(selectCell(8, 8), selectCell(9, 9)), 4, 4);
  assert.deepEqual(rectsOf(s), [{ r0: 3, r1: 3, c0: 3, c1: 3 }, { r0: 3, r1: 3, c0: 3, c1: 3 }]);
});

test("copyShape: same rows go side by side, same columns one under the other, anything else is refused", () => {
  assert.deepEqual(copyShape([{ r0: 1, r1: 2, c0: 4, c1: 4 }, { r0: 1, r1: 2, c0: 0, c1: 1 }]), { rows: [1, 2], cols: [0, 1, 4] });
  assert.deepEqual(copyShape([{ r0: 5, r1: 5, c0: 1, c1: 2 }, { r0: 1, r1: 2, c0: 1, c1: 2 }]), { rows: [1, 2, 5], cols: [1, 2] });
  assert.deepEqual(copyShape([{ r0: 1, r1: 2, c0: 1, c1: 2 }]), { rows: [1, 2], cols: [1, 2] }, "one range as before");
  assert.equal(copyShape([{ r0: 1, r1: 2, c0: 1, c1: 2 }, { r0: 5, r1: 5, c0: 4, c1: 4 }]), null);
});

test("adding the same cell again does not pile up copies of it", () => {
  let s = selectCell(2, 3);
  for (let i = 0; i < 5; i++) s = addRange(s, selectCell(2, 3));
  assert.equal(rectsOf(s).length, 1);
  s = addRange(addRange(selectCell(1, 1), selectCell(4, 4)), selectCell(1, 1));
  assert.equal(rectsOf(s).length, 2, "an earlier range re-added moves to the end instead of doubling");
});

test("unionRects covers each cell once, however the ranges overlap; mergeSpans joins touching spans", () => {
  const cells = (rs) => rs.reduce((n, q) => n + rectCells(q), 0);
  const u = unionRects([{ r0: 1, r1: 3, c0: 1, c1: 3 }, { r0: 2, r1: 5, c0: 3, c1: 4 }, { r0: 2, r1: 2, c0: 2, c1: 2 }, { r0: 1, r1: 3, c0: 1, c1: 3 }]);
  assert.equal(cells(u), 9 + 8 - 2);
  assert.deepEqual(mergeSpans([[5, 6], [1, 2], [3, 3], [9, 9], [2, 4]]), [[1, 6], [9, 9]]);
});
