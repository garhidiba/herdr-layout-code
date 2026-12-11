// A stand-in for Herdr's `herdr` module, its state in `world` for the test to set and read.
export const world = {
  shared: new Map(), files: new Map(), spaces: [{ id: "s1", active: true, machine: null }], layout: null, props: {}, execs: [], runs: [], notes: [], hcs: [], overlays: [],
  window: { visible: true },
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
};
export const exec = (cmd, args, opt) => { world.execs.push([cmd, args, opt]); return world.exec(cmd, args, opt); };
export const hc = async (args) => { world.hcs.push(args); return { code: 0, stdout: "{}", stderr: "" }; };
export const run = (name, args) => { world.runs.push([name, args]); return null; };
export const notify = (n) => { world.notes.push(n); return "n"; };
export const shared = (k) => world.shared.get(k);
export const setShared = (k, v) => { world.shared.set(k, v); return null; };
export const spaces = () => world.spaces;
export const layout = () => world.layout;
export const props = () => world.props;
export const openOverlay = (spec) => { world.overlays.push(spec); return "o"; };
export const readTextFile = async (p) => world.files.get(p) ?? null;
export const appHome = () => "/tmp/herdr-home";
export const nextCommand = () => new Promise(() => {});
export const checking = () => true;
export const window = () => world.window;
export const theme = () => new Proxy({}, { get: (_t, k) => `#${String(k)}` });
