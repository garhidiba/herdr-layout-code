#!/usr/bin/env node
// Streams a local iOS Simulator screen into rolling JPEG frames + meta.json via `xcrun simctl io screenshot`.
import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { frameName, maxFrameSeq, parseJpegSize, pruneOldFrames } from "../frames.js";

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const out = { interval: 150 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--udid") out.udid = argv[++i];
    else if (a === "--out-dir") out.outDir = argv[++i];
    else if (a === "--interval") out.interval = Math.max(50, Number(argv[++i]) || 150);
  }
  if (!out.udid || !out.outDir) {
    throw new Error("Usage: stream-ios.mjs --udid <udid> --out-dir <dir> [--interval 150]");
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.outDir, { recursive: true });

  let stopping = false;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { rmSync(opts.outDir, { recursive: true, force: true }); } catch {}
  };
  const stop = () => {
    stopping = true;
    cleanup();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.on("exit", cleanup);

  let seq = maxFrameSeq(readdirSync(opts.outDir));
  let dims = { width: 1179, height: 2556 };
  let failures = 0;

  while (!stopping) {
    const started = Date.now();
    seq += 1;
    const file = frameName(seq);
    const tmpImg = join(opts.outDir, `${file}.tmp.jpg`);
    const dstImg = join(opts.outDir, file);
    try {
      await execFileAsync("xcrun", ["simctl", "io", opts.udid, "screenshot", "--type=jpeg", tmpImg], { timeout: 5000 });
      const bytes = readFileSync(tmpImg);
      const parsed = parseJpegSize(bytes);
      if (parsed) dims = parsed;
      renameSync(tmpImg, dstImg);

      const metaTmp = join(opts.outDir, "meta.json.tmp");
      const metaDst = join(opts.outDir, "meta.json");
      writeFileSync(metaTmp, JSON.stringify({
        frame: file,
        deviceWidth: dims.width,
        deviceHeight: dims.height,
        at: Date.now(),
      }));
      renameSync(metaTmp, metaDst);

      for (const old of pruneOldFrames(readdirSync(opts.outDir), 6, file)) {
        try { unlinkSync(join(opts.outDir, old)); } catch {}
      }
      failures = 0;
    } catch {
      try { unlinkSync(tmpImg); } catch {}
      failures += 1;
      if (failures >= 10) break;
    }
    const wait = Math.max(0, opts.interval - (Date.now() - started));
    if (wait > 0 && !stopping) await sleep(wait);
  }
  cleanup();
}

main().catch((err) => {
  process.stderr.write(`${err?.message ?? err}\n`);
  process.exit(1);
});
