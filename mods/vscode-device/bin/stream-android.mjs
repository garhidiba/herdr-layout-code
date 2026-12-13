#!/usr/bin/env node
// Streams an Android device screen into rolling JPEG frames + meta.json:
// scrcpy-server (raw H.264 over adb forward) -> ffmpeg MJPEG pipe -> atomic frame files.
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { FRAME_RING_KEEP, createJpegSplitter, frameName, frameSeq, maxFrameSeq, parseJpegSize, parseScrcpyVersion, parseWmSize } from "../frames.js";
import { encodeControlMessage } from "../scrcpy-control.js";

function parseArgs(argv) {
  const out = { maxSize: 1080, maxFps: 60, port: 27183 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--serial") out.serial = argv[++i];
    else if (a === "--out-dir") out.outDir = argv[++i];
    else if (a === "--port") out.port = Number(argv[++i]);
    else if (a === "--adb-socket") out.adbSocket = argv[++i];
    else if (a === "--max-size") out.maxSize = Number(argv[++i]);
    else if (a === "--max-fps") out.maxFps = Number(argv[++i]);
  }
  if (!out.serial || !out.outDir || !Number.isFinite(out.port)) {
    throw new Error("Usage: stream-android.mjs --serial <serial> --out-dir <dir> --port <port> [--adb-socket <socket>]");
  }
  return out;
}

function findScrcpyServer() {
  const candidates = [
    process.env.SCRCPY_SERVER_PATH,
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
  ].filter(Boolean);
  for (const p of candidates) if (existsSync(p)) return p;
  try {
    const bin = execFileSync("sh", ["-c", "command -v scrcpy"], { encoding: "utf8" }).trim();
    if (bin) {
      const rel = join(dirname(bin), "..", "share", "scrcpy", "scrcpy-server");
      if (existsSync(rel)) return rel;
    }
  } catch {}
  return null;
}

export function streamHeaderLength(version) {
  const major = Number(String(version ?? "").split(".")[0]);
  if (Number.isFinite(major) && major >= 5) return 16;
  return Number.isFinite(major) && major === 4 ? 4 : 12;
}

export function parseStreamHeader(hdr, version) {
  const len = streamHeaderLength(version);
  if (!hdr || hdr.length < len) return null;
  let videoDims = null;
  if (len === 16) {
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 16);
    if (dv.getUint32(4, false) === 0x80000000) {
      const width = dv.getUint32(8, false), height = dv.getUint32(12, false);
      if (width > 0 && height > 0) videoDims = { width, height };
    }
  } else if (len === 12) {
    const dv = new DataView(hdr.buffer, hdr.byteOffset, 12);
    const width = dv.getUint32(4, false), height = dv.getUint32(8, false);
    if (width > 0 && height > 0) videoDims = { width, height };
  }
  return { videoDims, payload: hdr.length > len ? hdr.subarray(len) : null };
}

// Extracts the first complete H.264 Annex-B SPS NAL unit (type 7) as hex, or null if absent or truncated.
export function extractH264Sps(buf) {
  if (!buf || buf.length < 5) return null;
  const findStart = (from) => {
    for (let i = from; i + 2 < buf.length; i++) {
      if (buf[i] === 0 && buf[i + 1] === 0) {
        if (buf[i + 2] === 1) return { pos: i, len: 3 };
        if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) return { pos: i, len: 4 };
      }
    }
    return null;
  };
  let sc = findStart(0);
  while (sc) {
    const nalStart = sc.pos + sc.len;
    if (nalStart >= buf.length) return null;
    const next = findStart(nalStart);
    if ((buf[nalStart] & 0x1f) === 7) {
      if (!next || next.pos <= nalStart) return null;
      return Buffer.from(buf.subarray(nalStart, next.pos)).toString("hex");
    }
    sc = next;
  }
  return null;
}

export function hasVideoToolbox(env = process.env) {
  if (process.platform !== "darwin") return false;
  try {
    const out = execFileSync("ffmpeg", ["-hide_banner", "-hwaccels"], {
      env,
      encoding: "utf8",
      timeout: 3000,
    });
    return /\bvideotoolbox\b/i.test(out);
  } catch {
    return false;
  }
}

export function buildFfmpegArgs({ hwaccel = false } = {}) {
  const args = [
    "-nostdin", "-loglevel", "error", "-threads", "1",
    "-probesize", "4096", "-analyzeduration", "100000",
    "-flags", "low_delay",
  ];
  if (hwaccel === true) args.push("-hwaccel", "videotoolbox");
  args.push(
    "-f", "h264", "-i", "pipe:0",
    "-pix_fmt", "yuvj420p", "-strict", "unofficial",
    "-f", "mjpeg", "-q:v", "6", "-flush_packets", "1", "pipe:1",
  );
  return args;
}

function getScrcpyVersion() {
  const out = execFileSync("scrcpy", ["--version"], { encoding: "utf8", timeout: 5000 });
  const ver = parseScrcpyVersion(out);
  if (!ver) throw new Error(`Unable to parse scrcpy version from: ${out.split(/\r?\n/)[0]}`);
  return ver;
}

function connectDualSockets(port, { deadlineMs = 5000, retryMs = 100 } = {}) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (Date.now() - start >= deadlineMs) {
        return reject(new Error(`Timed out waiting for H.264 stream on 127.0.0.1:${port}`));
      }
      const videoSock = net.connect({ host: "127.0.0.1", port });
      let ctrlSock = null;
      let settled = false;
      const retry = () => {
        if (settled) return;
        settled = true;
        try { ctrlSock?.destroy(); } catch {}
        try { videoSock.destroy(); } catch {}
        setTimeout(attempt, retryMs);
      };
      videoSock.once("connect", () => {
        if (settled) return;
        ctrlSock = net.connect({ host: "127.0.0.1", port });
        ctrlSock.on("error", () => {});
      });
      videoSock.once("data", (firstChunk) => {
        if (settled) return;
        settled = true;
        videoSock.pause();
        videoSock.removeListener("error", retry);
        videoSock.removeListener("close", retry);
        videoSock.removeListener("end", retry);
        resolve({ videoSock, ctrlSock, firstChunk });
      });
      videoSock.once("error", retry);
      videoSock.once("close", retry);
      videoSock.once("end", retry);
    };
    attempt();
  });
}

export function writeFrameAtomic(outDir, seq, jpeg, dims, ctrlReady = false) {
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
    ...(ctrlReady ? { ctrlReady: true } : {}),
    at: Date.now(),
  }));
  renameSync(metaTmp, metaDst);
  return file;
}

export function captureInitialFrame({ serial, outDir, maxSize, dims, env, seq = 1, ctrlReady = false }) {
  try {
    const png = execFileSync("adb", ["-s", serial, "exec-out", "screencap", "-p"], {
      env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 5000,
    });
    if (!png || png.length === 0) return false;
    const jpeg = execFileSync(
      "ffmpeg",
      [
        "-nostdin", "-loglevel", "error",
        "-f", "image2pipe", "-vcodec", "png", "-i", "pipe:0",
        "-vf", `scale='min(${maxSize},iw)':'min(${maxSize},ih)':force_original_aspect_ratio=decrease`,
        "-pix_fmt", "yuvj420p", "-strict", "unofficial",
        "-q:v", "4", "-f", "mjpeg", "pipe:1",
      ],
      {
        env,
        input: png,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5000,
      },
    );
    if (!jpeg || jpeg.length === 0) return false;
    writeFrameAtomic(outDir, seq, jpeg, dims, ctrlReady);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = opts.adbSocket ? { ...process.env, ADB_SERVER_SOCKET: opts.adbSocket } : process.env;
  const adb = (args, extra = {}) => execFileSync("adb", ["-s", opts.serial, ...args], { env, encoding: "utf8", timeout: 10000, ...extra });

  const serverPath = findScrcpyServer();
  if (!serverPath) throw new Error("scrcpy-server not found");
  const version = getScrcpyVersion();
  const scid = ((randomBytes(4).readUInt32BE(0) & 0x7fffffff) >>> 0).toString(16).padStart(8, "0");

  mkdirSync(opts.outDir, { recursive: true });
  const ownerFile = join(opts.outDir, "owner.txt");
  const ownerId = `${scid}:${process.pid}`;
  writeFileSync(ownerFile, ownerId);

  let dims = { width: 1080, height: 2400 };
  try {
    const parsed = parseWmSize(adb(["shell", "wm", "size"]));
    if (parsed) dims = parsed;
  } catch {}

  let serverChild = null;
  let ffmpegChild = null;
  let sock = null;
  let ctrlSock = null;
  let ctrlWatcher = null;
  let ctrlSweep = null;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { clearInterval(ctrlSweep); } catch {}
    try { ctrlWatcher?.close(); } catch {}
    try { ctrlSock?.destroy(); } catch {}
    try { sock?.destroy(); } catch {}
    try { ffmpegChild?.kill("SIGTERM"); } catch {}
    try { serverChild?.kill("SIGTERM"); } catch {}
    try { adb(["shell", "pkill", "-f", `scrcpy.Server.*scid=${scid}`], { timeout: 3000 }); } catch {}
    let isOwner = false;
    try { isOwner = readFileSync(ownerFile, "utf8").trim() === ownerId; } catch {}
    if (isOwner) {
      try { adb(["forward", "--remove", `tcp:${opts.port}`], { timeout: 3000 }); } catch {}
      try { rmSync(opts.outDir, { recursive: true, force: true }); } catch {}
    }
  };

  const exitClean = (code = 0) => {
    cleanup();
    process.exit(code);
  };
  process.on("SIGTERM", () => exitClean(0));
  process.on("SIGINT", () => exitClean(0));
  process.on("exit", cleanup);

  const existingFrames = readdirSync(opts.outDir)
    .filter((f) => /^f-\d+\.jpg$/.test(f))
    .sort((a, b) => (frameSeq(a) ?? 0) - (frameSeq(b) ?? 0));
  let seq = maxFrameSeq(existingFrames);
  const writtenFrames = [...existingFrames];
  if (captureInitialFrame({ serial: opts.serial, outDir: opts.outDir, maxSize: opts.maxSize, dims, env, seq: seq + 1, ctrlReady: true })) {
    seq += 1;
    const file = frameName(seq);
    writtenFrames.push(file);
    while (writtenFrames.length > FRAME_RING_KEEP) {
      const old = writtenFrames.shift();
      if (old !== file) {
        try { unlinkSync(join(opts.outDir, old)); } catch {}
      }
    }
  }

  adb(["push", serverPath, "/data/local/tmp/scrcpy-server.jar"]);
  adb(["forward", `tcp:${opts.port}`, `localabstract:scrcpy_${scid}`]);

  serverChild = spawn(
    "adb",
    [
      "-s", opts.serial, "shell",
      "CLASSPATH=/data/local/tmp/scrcpy-server.jar",
      "app_process", "/", "com.genymobile.scrcpy.Server", version,
      `scid=${scid}`,
      "cleanup=false",
      "tunnel_forward=true",
      "send_dummy_byte=false",
      "send_device_meta=false",
      "send_frame_meta=false",
      "audio=false",
      "control=true",
      "video_bit_rate=4000000",
      `max_size=${opts.maxSize}`,
      `max_fps=${opts.maxFps}`,
    ],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  serverChild.on("exit", () => exitClean(0));

  const conn = await connectDualSockets(opts.port);
  sock = conn.videoSock;
  ctrlSock = conn.ctrlSock;

  let videoDims = { ...dims };
  const scaleMsg = (msg) => {
    if (!msg || typeof msg !== "object" || (msg.type !== "touch" && msg.type !== "scroll")) return msg;
    const x = msg.x !== undefined ? Math.round((msg.x * videoDims.width) / dims.width) : msg.x;
    const y = msg.y !== undefined ? Math.round((msg.y * videoDims.height) / dims.height) : msg.y;
    return { ...msg, x, y, width: videoDims.width, height: videoDims.height };
  };

  let drainingCtrl = false;
  const drainControlFiles = () => {
    if (drainingCtrl || !ctrlSock || ctrlSock.destroyed) return;
    drainingCtrl = true;
    try {
      const files = readdirSync(opts.outDir).filter((f) => /^c-\d+\.json$/.test(f)).sort();
      for (const f of files) {
        const p = join(opts.outDir, f);
        let raw = "";
        try { raw = readFileSync(p, "utf8"); } catch { continue; }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          try {
            if (Date.now() - statSync(p).mtimeMs > 500) unlinkSync(p);
          } catch {}
          continue;
        }
        try { unlinkSync(p); } catch {}
        try {
          const msg = scaleMsg(parsed);
          for (const pkt of encodeControlMessage(msg, videoDims)) ctrlSock.write(pkt);
        } catch {}
      }
    } catch {}
    finally { drainingCtrl = false; }
  };

  try {
    ctrlWatcher = watch(opts.outDir, (_ev, name) => {
      if (!name || /^c-\d+\.json$/.test(String(name))) drainControlFiles();
    });
  } catch {}
  ctrlSweep = setInterval(drainControlFiles, 100);
  drainControlFiles();

  let useHwAccel = false;
  const startFfmpeg = () => {
    const prev = ffmpegChild;
    let framesFromCurrentFfmpeg = 0;
    const child = spawn(
      "ffmpeg",
      buildFfmpegArgs({ hwaccel: useHwAccel }),
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    const push = createJpegSplitter((jpeg) => {
      if (child !== ffmpegChild) return;
      framesFromCurrentFfmpeg += 1;
      const sz = parseJpegSize(jpeg);
      if (sz) {
        videoDims = sz;
        dims = sz;
      }
      seq += 1;
      const file = writeFrameAtomic(opts.outDir, seq, jpeg, dims, true);
      writtenFrames.push(file);
      while (writtenFrames.length > FRAME_RING_KEEP) {
        const old = writtenFrames.shift();
        if (old !== file) {
          try { unlinkSync(join(opts.outDir, old)); } catch {}
        }
      }
    });
    child.stdout.on("data", (chunk) => push(chunk));
    child.on("exit", () => {
      if (child !== ffmpegChild) return;
      if (!cleaned && framesFromCurrentFfmpeg === 0 && useHwAccel) {
        useHwAccel = false;
        startFfmpeg();
        return;
      }
      exitClean(0);
    });
    child.stdin.on("error", () => {});
    ffmpegChild = child;
    if (prev) {
      try { prev.stdin.end(); } catch {}
      try { prev.kill("SIGTERM"); } catch {}
    }
  };

  startFfmpeg();
  sock.on("close", () => exitClean(0));
  sock.on("error", () => exitClean(1));

  // When the device rotates, scrcpy-server restarts MediaCodec with a new SPS; respawn ffmpeg so its
  // mjpeg output adopts the new landscape/portrait dimensions instead of stretching into the initial size.
  let lastSps = null;
  const writeH264 = (chunk) => {
    if (!chunk || chunk.length === 0) return;
    if (chunk.length === 12 && chunk.readUInt32BE(0) === 0x80000000) {
      const width = chunk.readUInt32BE(4), height = chunk.readUInt32BE(8);
      if (width > 0 && height > 0) videoDims = { width, height };
      return;
    }
    const sps = extractH264Sps(chunk);
    if (sps) {
      if (lastSps && sps !== lastSps) startFfmpeg();
      lastSps = sps;
    }
    ffmpegChild?.stdin.write(chunk);
  };

  // Strip the scrcpy stream meta header (4 bytes on v4+, 12 bytes on v2/v3) before piping raw H.264 to ffmpeg.
  const headerLen = streamHeaderLength(version);
  const applyCodecHeader = (hdr) => {
    const parsed = parseStreamHeader(hdr, version);
    if (!parsed) return false;
    if (parsed.videoDims) videoDims = parsed.videoDims;
    if (parsed.payload) writeH264(parsed.payload);
    return true;
  };
  let codecHeader = conn.firstChunk;
  if (codecHeader.length >= headerLen) {
    applyCodecHeader(codecHeader);
    codecHeader = null;
  }
  sock.on("data", (chunk) => {
    if (codecHeader) {
      codecHeader = Buffer.concat([codecHeader, chunk]);
      if (codecHeader.length < headerLen) return;
      applyCodecHeader(codecHeader);
      codecHeader = null;
      return;
    }
    writeH264(chunk);
  });
  sock.resume();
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
