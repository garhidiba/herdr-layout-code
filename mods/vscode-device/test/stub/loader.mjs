// Resolves gpui-kit, gpui-base and herdr to test stand-ins (stub/ui.mjs, stub/herdr.mjs), so a test can render the
// column's view in node. Load it with `register("./stub/loader.mjs", import.meta.url)` before importing main.js.
const UI = new URL("./ui.mjs", import.meta.url).href, HERDR = new URL("./herdr.mjs", import.meta.url).href, NET = new URL("./net.mjs", import.meta.url).href;
export async function resolve(spec, ctx, next) {
  if (spec === "gpui-kit" || spec === "gpui-base") return { url: UI, shortCircuit: true };
  if (spec === "herdr") return { url: HERDR, shortCircuit: true };
  if (spec === "net") return { url: NET, shortCircuit: true };
  return next(spec, ctx);
}
