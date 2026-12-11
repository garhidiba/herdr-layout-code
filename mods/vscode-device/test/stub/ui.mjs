// A stand-in for gpui-kit / gpui-base: builders record their calls and children, nothing draws.
const el = () => {
  const node = { calls: [], kids: [] };
  const p = new Proxy(node, {
    get(t, k) {
      if (k in t || typeof k === "symbol") return t[k];
      return (...a) => {
        if (k === "when") return a[0] ? (a[1](p) ?? p) : p;
        if (k === "child") t.kids.push(a[0]);
        else if (k === "children") t.kids.push(...a[0]);
        else t.calls.push([k, ...a]);
        return p;
      };
    },
  });
  return p;
};
export class View {}
export const div = el, h_flex = el, v_flex = el;
export const svg = (path) => { const e = el(); e.calls.push(["svg", path]); return e; };
export const image = (path) => { const e = el(); e.calls.push(["image", path]); return e; };
export const Input = { new: () => el() };
export const InputState = {
  new: () => { let v = ""; const on = {}; return { on: (e, h) => { on[e] = h; }, handlers: on, value: () => v, set_value: (x) => { v = x; } }; },
};

// Every string drawn in a tree, in order.
export const texts = (n) => (typeof n === "string" ? [n] : n?.kids ? n.kids.flatMap(texts) : []);
// The element with id `id`, or null.
export function byId(n, id) {
  if (!n?.calls) return null;
  if (n.calls.some(([k, v]) => k === "id" && v === id)) return n;
  for (const k of n.kids) { const f = byId(k, id); if (f) return f; }
  return null;
}
// The last call `name` on the element with id `id` (its handler, its tooltip…).
export const call = (n, id, name) => byId(n, id)?.calls.findLast(([k]) => k === name)?.at(-1) ?? null;

// A Context for handlers: spawned tasks run to the end before `cx.idle()` resolves.
export function fakeCx() {
  const tasks = [];
  const cx = {
    notified: 0, notify() { cx.notified++; }, stop_propagation() {}, sleep: async () => {},
    spawn(fn) { tasks.push(fn(cx)); },
    idle: async () => { while (tasks.length) await tasks.shift(); },
  };
  return cx;
}
