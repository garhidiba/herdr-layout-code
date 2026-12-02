// node --test mods/vscode-explorer/test/selection.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { emptySel, selectOne, toggleOne, selectRange, extendStep, selectAll, pruneBelow, selectedRows, topLevelRows } from "../selection.js";

const rows = [
  { path: "src", dir: true, depth: 0 },
  { path: "src/a.js", dir: false, depth: 1 },
  { path: "src/b.js", dir: false, depth: 1 },
  { path: "lib", dir: true, depth: 0 },
  { path: "README.md", dir: false, depth: 0 },
];

test("emptySel and selectOne set items, focus, and anchor", () => {
  const e = emptySel();
  assert.deepEqual([...e.items], []);
  assert.equal(e.focus, null);
  assert.equal(e.anchor, null);

  const s = selectOne("src/a.js");
  assert.deepEqual([...s.items], ["src/a.js"]);
  assert.equal(s.focus, "src/a.js");
  assert.equal(s.anchor, "src/a.js");

  const n = selectOne(null);
  assert.deepEqual([...n.items], []);
  assert.equal(n.focus, null);
});

test("toggleOne adds and removes items while updating focus and anchor", () => {
  let s = selectOne("src/a.js");
  s = toggleOne(s, "README.md");
  assert.deepEqual([...s.items], ["src/a.js", "README.md"]);
  assert.equal(s.focus, "README.md");
  assert.equal(s.anchor, "README.md");

  s = toggleOne(s, "src/a.js");
  assert.deepEqual([...s.items], ["README.md"]);
  assert.equal(s.focus, "src/a.js");
  assert.equal(s.anchor, "src/a.js");
});

test("selectRange selects between anchor and target, and add merges with existing items", () => {
  const s0 = selectOne("src/a.js");
  const s1 = selectRange(s0, rows, "lib");
  assert.deepEqual([...s1.items], ["src/a.js", "src/b.js", "lib"]);
  assert.equal(s1.anchor, "src/a.js");
  assert.equal(s1.focus, "lib");

  const s2 = selectRange(s1, rows, "src", { add: false });
  assert.deepEqual([...s2.items], ["src", "src/a.js"]);
  assert.equal(s2.anchor, "src/a.js");
  assert.equal(s2.focus, "src");

  const dis = toggleOne(selectOne("README.md"), "src/b.js");
  const s3 = selectRange(dis, rows, "src", { add: true });
  assert.deepEqual(new Set(s3.items), new Set(["README.md", "src", "src/a.js", "src/b.js"]));
});

test("extendStep expands selection up and down, or picks first row when unfocused", () => {
  assert.equal(extendStep(emptySel(), [], "down").focus, null);
  const first = extendStep(emptySel(), rows, "down");
  assert.deepEqual([...first.items], ["src"]);
  assert.equal(first.focus, "src");

  const down = extendStep(first, rows, "down");
  assert.deepEqual([...down.items], ["src", "src/a.js"]);
  assert.equal(down.focus, "src/a.js");
  assert.equal(down.anchor, "src");

  const backUp = extendStep(down, rows, "up");
  assert.deepEqual([...backUp.items], ["src"]);
  assert.equal(backUp.focus, "src");
});

test("selectAll selects every row and keeps existing focus if present", () => {
  assert.deepEqual([...selectAll(emptySel(), []).items], []);

  const all = selectAll(selectOne("src/b.js"), rows);
  assert.equal(all.items.size, rows.length);
  assert.equal(all.focus, "src/b.js");
  assert.equal(all.anchor, "src");

  const fallback = selectAll(selectOne("gone.js"), rows);
  assert.equal(fallback.focus, "src");
});

test("pruneBelow removes descendants and moves focus/anchor to collapsed folder", () => {
  const s = { items: new Set(["src", "src/a.js", "src/b.js", "README.md"]), focus: "src/a.js", anchor: "src/b.js" };
  const p = pruneBelow(s, "src");
  assert.deepEqual([...p.items], ["src", "README.md"]);
  assert.equal(p.focus, "src");
  assert.equal(p.anchor, "src");
});

test("selectedRows preserves display order and topLevelRows drops nested children of selected dirs", () => {
  const s = { items: new Set(["README.md", "src/a.js", "src"]), focus: "src", anchor: "src" };
  const picked = selectedRows(s, rows);
  assert.deepEqual(picked.map(r => r.path), ["src", "src/a.js", "README.md"]);
  assert.deepEqual(topLevelRows(picked).map(r => r.path), ["src", "README.md"]);
});
