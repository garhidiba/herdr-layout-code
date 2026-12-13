#!/usr/bin/env node
// Streams a local or remote iOS Simulator screen into rolling JPEG frames + meta.json:
// prefers ScreenCaptureKit H.264 (sim-capture.swift) -> ffmpeg MJPEG pipe, falling back to `xcrun simctl io screenshot`.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { FRAME_RING_KEEP, createJpegSplitter, frameName, frameSeq, maxFrameSeq, parseJpegSize } from "../frames.js";
import { extractH264Sps } from "./stream-android.mjs";

const execFileAsync = promisify(execFile);

const SSH_OPTS = [
  "-o", "BatchMode=yes",
  "-o", "Compression=no",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=3",
  "-o", "ConnectTimeout=10",
];

const REMOTE_CAPTURE_SCRIPT = `
CACHE="$HOME/.cache/herdr-vscode"
BIN="$CACHE/sim-capture"
SRC="$CACHE/sim-capture.swift"
HASH="$CACHE/sim-capture.sha256"
CUR=""
if [ -f "$HASH" ]; then CUR=$(cat "$HASH" 2>/dev/null || true); fi
if [ ! -x "$BIN" ] || [ "$CUR" != "$1" ]; then
  swiftc -O -parse-as-library "$SRC" -o "$BIN.tmp" || exit 1
  codesign --force --sign - "$BIN.tmp" >/dev/null 2>&1 || true
  mv -f "$BIN.tmp" "$BIN"
  printf '%s' "$1" > "$HASH"
fi
if [ -n "$4" ]; then
  exec "$BIN" --max-size "$2" --fps "$3" --title "$4"
fi
exec "$BIN" --max-size "$2" --fps "$3"
`.trim();

const REMOTE_SCREENSHOT_SCRIPT = 'f="/tmp/herdr-ios-$$.jpg"; xcrun simctl io "$1" screenshot --type=jpeg "$f" >/dev/null 2>&1 && cat "$f"; rc=$?; rm -f "$f"; exit $rc';

export function parseArgs(argv) {
  const out = { interval: 150, maxSize: 1080, fps: 24 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--udid") out.udid = argv[++i];
    else if (a === "--out-dir") out.outDir = argv[++i];
    else if (a === "--interval") out.interval = Math.max(50, Number(argv[++i]) || 150);
    else if (a === "--title") out.title = argv[++i];
    else if (a === "--max-size") out.maxSize = Math.max(64, Number(argv[++i]) || 1080);
    else if (a === "--fps") out.fps = Math.min(60, Math.max(1, Number(argv[++i]) || 24));
    else if (a === "--ssh-target") out.sshTarget = argv[++i];
  }
  if (!out.udid || !out.outDir) {
    throw new Error("Usage: stream-ios.mjs --udid <udid> --out-dir <dir> [--interval 150] [--title <name>] [--max-size 1080] [--fps 24] [--ssh-target <target>]");
  }
  return out;
}

export function sshAddress(target) {
  const m = /^([^[\]]*?):(\d+)$/.exec(target);
  return m ? ["-p", m[2], m[1]] : [target];
}

export function buildIosFfmpegArgs({ hwaccel = false } = {}) {
  const args = [
    "-nostdin", "-loglevel", "error", "-threads", "1",
    "-flags", "low_delay",
    "-probesize", "32768", "-analyzeduration", "100000",
  ];
  if (hwaccel) {
    args.push("-hwaccel", "videotoolbox");
  }
  args.push(
    "-f", "h264", "-i", "pipe:0",
    "-pix_fmt", "yuvj420p", "-strict", "unofficial",
    "-f", "mjpeg", "-q:v", "4", "-flush_packets", "1", "pipe:1",
  );
  return args;
}

export function classifyCaptureError(stderr) {
  const text = String(stderr ?? "").trim();
  if (!text) return null;
  if (/ERR_PERMISSION\b/.test(text)) return "permission";
  if (/ERR_NO_WINDOW\b/.test(text)) return "no_window";
  if (/ERR_ENCODER\b/.test(text)) return "encoder";
  if (/ERR_CAPTURE\b/.test(text)) return "capture";
  if (/ERR_STREAM\b/.test(text)) return "stream";
  return "unknown";
}

export function buildRemoteCaptureCmd({ title = "", maxSize = 1080, fps = 24, sha256 = "" } = {}) {
  return [
    "sh", "-c", REMOTE_CAPTURE_SCRIPT, "herdr-vscode",
    String(sha256 ?? ""),
    String(maxSize ?? 1080),
    String(fps ?? 24),
    String(title ?? ""),
  ];
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hasCommand(name) {
  try {
    execFileSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "herdr-vscode", name], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function writeFrameAtomic(outDir, seq, jpeg, dims) {
  const file = frameName(seq);
  const tmpImg = join(outDir, `${file}.tmp`);
  const dstImg = join(outDir, file);
  writeFileSync(tmpImg, jpeg);
  renameSync(tmpImg, dstImg);

  const metaTmp = join(outDir, "meta.json.tmp");
  const metaDst = join(outDir, "meta.json");
  writeFileSync(metaTmp, JSON.stringify({
    frame: file,
    deviceWidth: dims.width,
    deviceHeight: dims.height,
    at: Date.now(),
  }));
  renameSync(metaTmp, metaDst);
  return file;
}

function createFrameRing(outDir, keep = FRAME_RING_KEEP) {
  const ring = readdirSync(outDir)
    .filter((f) => /^f-\d+\.jpg$/.test(f))
    .sort((a, b) => (frameSeq(a) ?? 0) - (frameSeq(b) ?? 0));
  return (file) => {
    ring.push(file);
    while (ring.length > keep) {
      const old = ring.shift();
      if (old && old !== file) {
        try { unlinkSync(join(outDir, old)); } catch {}
      }
    }
  };
}

function ensureLocalSimCapture() {
  if (!hasCommand("swiftc") || !hasCommand("ffmpeg")) return null;
  const srcPath = join(dirname(fileURLToPath(import.meta.url)), "sim-capture.swift");
  if (!existsSync(srcPath)) return null;
  const srcBytes = readFileSync(srcPath);
  const sha256 = createHash("sha256").update(srcBytes).digest("hex");

  const cacheDir = join(homedir(), ".cache", "herdr-vscode");
  const binPath = join(cacheDir, "sim-capture");
  const hashPath = join(cacheDir, "sim-capture.sha256");

  let currentHash = "";
  try { currentHash = readFileSync(hashPath, "utf8").trim(); } catch {}
  if (!existsSync(binPath) || currentHash !== sha256) {
    mkdirSync(cacheDir, { recursive: true });
    const tmpBin = `${binPath}.tmp`;
    try {
      execFileSync("swiftc", ["-O", "-parse-as-library", srcPath, "-o", tmpBin], { timeout: 60000 });
      try { execFileSync("codesign", ["--force", "--sign", "-", tmpBin], { timeout: 10000, stdio: "ignore" }); } catch {}
      renameSync(tmpBin, binPath);
      writeFileSync(hashPath, sha256);
    } catch {
      try { unlinkSync(tmpBin); } catch {}
      return null;
    }
  }
  return binPath;
}

async function ensureRemoteSimCaptureSource(sshTarget) {
  const srcPath = join(dirname(fileURLToPath(import.meta.url)), "sim-capture.swift");
  if (!existsSync(srcPath)) return null;
  const srcBytes = readFileSync(srcPath);
  const sha256 = createHash("sha256").update(srcBytes).digest("hex");
  const addr = sshAddress(sshTarget);

  const checkScript = 'mkdir -p "$HOME/.cache/herdr-vscode" && [ -f "$HOME/.cache/herdr-vscode/sim-capture.swift" ] && [ "$(cat "$HOME/.cache/herdr-vscode/sim-capture.sha256" 2>/dev/null)" = "$1" ]';
  try {
    await execFileAsync("ssh", [...SSH_OPTS, ...addr, "sh", "-c", shQuote(checkScript), "herdr-vscode", shQuote(sha256)], { timeout: 10000 });
    return sha256;
  } catch {}

  const uploadScript = 'mkdir -p "$HOME/.cache/herdr-vscode" && cat > "$HOME/.cache/herdr-vscode/sim-capture.swift.tmp" && mv -f "$HOME/.cache/herdr-vscode/sim-capture.swift.tmp" "$HOME/.cache/herdr-vscode/sim-capture.swift"';
  try {
    execFileSync("ssh", [...SSH_OPTS, ...addr, "sh", "-c", shQuote(uploadScript)], {
      input: srcBytes,
      timeout: 15000,
    });
    return sha256;
  } catch {
    return null;
  }
}

function runH264Pipeline({ spawnCapture, outDir, dimsRef, seqRef, pushRing, isStopping }) {
  return new Promise((resolve) => {
    let captureChild = null;
    let ffmpegChild = null;
    let useHwaccel = true;
    let framesTotal = 0;
    let framesInFfmpeg = 0;
    let lastSps = null;
    let captureStderr = "";
    let captureExited = false;
    let captureCode = null;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      try { ffmpegChild?.kill("SIGTERM"); } catch {}
      try { captureChild?.kill("SIGTERM"); } catch {}
      resolve({ producedFrame: framesTotal > 0, stderr: captureStderr, code: captureCode });
    };

    const startFfmpeg = () => {
      const prev = ffmpegChild;
      framesInFfmpeg = 0;
      const child = spawn("ffmpeg", buildIosFfmpegArgs({ hwaccel: useHwaccel }), {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const push = createJpegSplitter((jpeg) => {
        if (child !== ffmpegChild || isStopping()) return;
        const sz = parseJpegSize(jpeg);
        if (sz) dimsRef.current = sz;
        framesTotal += 1;
        framesInFfmpeg += 1;
        seqRef.value += 1;
        const file = writeFrameAtomic(outDir, seqRef.value, jpeg, dimsRef.current);
        pushRing(file);
      });
      child.stdout.on("data", (chunk) => push(chunk));
      child.stdin.on("error", () => {});
      child.on("exit", () => {
        if (child !== ffmpegChild) return;
        if (!captureExited && !isStopping() && framesInFfmpeg === 0 && useHwaccel) {
          useHwaccel = false;
          startFfmpeg();
          return;
        }
        finish();
      });
      ffmpegChild = child;
      if (prev) {
        try { prev.stdin.end(); } catch {}
        try { prev.kill("SIGTERM"); } catch {}
      }
    };

    startFfmpeg();
    captureChild = spawnCapture();
    captureChild.stderr.on("data", (d) => {
      if (captureStderr.length < 4096) captureStderr += d.toString("utf8");
    });
    captureChild.stdout.on("data", (chunk) => {
      if (isStopping() || !chunk || chunk.length === 0) return;
      const sps = extractH264Sps(chunk);
      if (sps) {
        if (lastSps && sps !== lastSps) startFfmpeg();
        lastSps = sps;
      }
      ffmpegChild?.stdin.write(chunk);
    });
    captureChild.on("error", (err) => {
      captureStderr += err?.message ?? String(err);
      captureExited = true;
      finish();
    });
    captureChild.on("exit", (code) => {
      captureExited = true;
      captureCode = code;
      try { ffmpegChild?.stdin.end(); } catch {}
      setTimeout(finish, 200);
    });
  });
}

async function runScreenshotPolling({ opts, dimsRef, seqRef, pushRing, isStopping }) {
  let failures = 0;
  while (!isStopping()) {
    const started = Date.now();
    seqRef.value += 1;
    const file = frameName(seqRef.value);
    const tmpImg = join(opts.outDir, `${file}.tmp.jpg`);
    try {
      let bytes;
      if (opts.sshTarget) {
        bytes = (await execFileAsync(
          "ssh",
          [...SSH_OPTS, ...sshAddress(opts.sshTarget), "sh", "-c", shQuote(REMOTE_SCREENSHOT_SCRIPT), "herdr-vscode", shQuote(opts.udid)],
          { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 10000 },
        )).stdout;
        if (!bytes || bytes.length === 0) throw new Error("empty screenshot");
      } else {
        await execFileAsync("xcrun", ["simctl", "io", opts.udid, "screenshot", "--type=jpeg", tmpImg], { timeout: 5000 });
        bytes = readFileSync(tmpImg);
        try { unlinkSync(tmpImg); } catch {}
      }
      const parsed = parseJpegSize(bytes);
      if (parsed) dimsRef.current = parsed;
      const written = writeFrameAtomic(opts.outDir, seqRef.value, bytes, dimsRef.current);
      pushRing(written);
      failures = 0;
    } catch {
      try { unlinkSync(tmpImg); } catch {}
      failures += 1;
      if (failures >= 10) break;
    }
    const wait = Math.max(0, opts.interval - (Date.now() - started));
    if (wait > 0 && !isStopping()) await sleep(wait);
  }
}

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

  const seqRef = { value: maxFrameSeq(readdirSync(opts.outDir)) };
  const dimsRef = { current: { width: 1179, height: 2556 } };
  const pushRing = createFrameRing(opts.outDir, FRAME_RING_KEEP);
  const isStopping = () => stopping;

  if (!opts.sshTarget) {
    const binPath = ensureLocalSimCapture();
    if (binPath && !stopping) {
      const args = ["--max-size", String(opts.maxSize), "--fps", String(opts.fps)];
      if (opts.title) args.push("--title", opts.title);
      const res = await runH264Pipeline({
        spawnCapture: () => spawn(binPath, args, { stdio: ["ignore", "pipe", "pipe"] }),
        outDir: opts.outDir,
        dimsRef,
        seqRef,
        pushRing,
        isStopping,
      });
      if (res.producedFrame || stopping) {
        cleanup();
        return;
      }
      const kind = classifyCaptureError(res.stderr);
      if (kind) process.stderr.write(`sim-capture fallback (${kind}): ${res.stderr.trim()}\n`);
    }
  } else if (hasCommand("ffmpeg")) {
    const sha256 = await ensureRemoteSimCaptureSource(opts.sshTarget);
    if (sha256 && !stopping) {
      const remoteCmd = buildRemoteCaptureCmd({
        title: opts.title,
        maxSize: opts.maxSize,
        fps: opts.fps,
        sha256,
      });
      const res = await runH264Pipeline({
        spawnCapture: () => spawn("ssh", [...SSH_OPTS, ...sshAddress(opts.sshTarget), ...remoteCmd.map(shQuote)], {
          stdio: ["ignore", "pipe", "pipe"],
        }),
        outDir: opts.outDir,
        dimsRef,
        seqRef,
        pushRing,
        isStopping,
      });
      if (res.producedFrame || stopping) {
        cleanup();
        return;
      }
      const kind = classifyCaptureError(res.stderr);
      if (kind) process.stderr.write(`remote sim-capture fallback (${kind}): ${res.stderr.trim()}\n`);
    }
  }

  await runScreenshotPolling({ opts, dimsRef, seqRef, pushRing, isStopping });
  cleanup();
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exit(1);
  });
}
