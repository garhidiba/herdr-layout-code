// node --test mods/vscode-device/test/frames.test.mjs — JPEG stream framing, SOF dimension parsing, wm size / scrcpy
// version parsing, and rolling frame retention.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRAME_RING_KEEP,
  FRAME_TRAIL_MAX,
  frameSeq,
  advanceFrameState,
  markFrameRendered,
  visibleFrameLayers,
  createJpegSplitter,
  parseJpegSize,
  parseWmSize,
  parseScrcpyVersion,
  frameName,
  frameDirKey,
  maxFrameSeq,
  pruneOldFrames,
} from "../frames.js";
import { captureInitialFrame, streamHeaderLength, parseStreamHeader, extractH264Sps, buildFfmpegArgs, hasVideoToolbox } from "../bin/stream-android.mjs";

const makeJpeg = (payload = [0x01, 0x02, 0x03]) => Uint8Array.from([0xff, 0xd8, ...payload, 0xff, 0xd9]);

function makeSofJpeg(marker, width, height) {
  // Minimal JPEG: SOI + APP0 (4 bytes) + SOFn (precision 8, height BE16, width BE16, 1 component) + EOI
  return Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, marker, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
}

test("createJpegSplitter extracts complete frames across arbitrary chunk splits and skips leading junk", () => {
  const frames = [];
  const push = createJpegSplitter((f) => frames.push(Array.from(f)));
  const f1 = makeJpeg([0x11, 0xff, 0x00, 0x22]);
  const f2 = makeJpeg([0x33, 0x44]);
  const stream = Uint8Array.from([0x00, 0xaa, ...f1, 0xbb, ...f2]);

  // Feed 1 byte at a time so SOI (FF D8) and EOI (FF D9) are always split across chunks.
  for (let i = 0; i < stream.length; i++) {
    push(stream.subarray(i, i + 1));
  }
  assert.deepEqual(frames, [Array.from(f1), Array.from(f2)]);
});

test("createJpegSplitter handles multiple frames inside a single chunk", () => {
  const frames = [];
  const push = createJpegSplitter((f) => frames.push(f.length));
  const f1 = makeJpeg([0xaa]);
  const f2 = makeJpeg([0xbb, 0xcc]);
  const combined = new Uint8Array(f1.length + f2.length);
  combined.set(f1, 0);
  combined.set(f2, f1.length);
  push(combined);
  assert.deepEqual(frames, [f1.length, f2.length]);
});

test("parseJpegSize extracts width and height from SOF0 and SOF2 markers", () => {
  assert.deepEqual(parseJpegSize(makeSofJpeg(0xc0, 1179, 2556)), { width: 1179, height: 2556 });
  assert.deepEqual(parseJpegSize(makeSofJpeg(0xc2, 720, 1600)), { width: 720, height: 1600 });
  assert.equal(parseJpegSize(Uint8Array.from([0x00, 0x01, 0x02])), null);
  assert.equal(parseJpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])), null);
});

test("parseWmSize prefers Override size over Physical size", () => {
  assert.deepEqual(parseWmSize("Physical size: 1080x2400\n"), { width: 1080, height: 2400 });
  assert.deepEqual(
    parseWmSize("Physical size: 1080x2400\nOverride size: 720x1600\n"),
    { width: 720, height: 1600 },
  );
  assert.equal(parseWmSize(""), null);
});

test("parseScrcpyVersion reads version token from scrcpy --version output", () => {
  assert.equal(parseScrcpyVersion("scrcpy 4.1 <https://github.com/Genymobile/scrcpy>\n\nDependencies:\n"), "4.1");
  assert.equal(parseScrcpyVersion("scrcpy 2.7.1\n"), "2.7.1");
  assert.equal(parseScrcpyVersion("unknown output"), null);
});

test("frameName, frameDirKey, and pruneOldFrames keep the newest N frames", () => {
  assert.equal(frameName(1), "f-000001.jpg");
  assert.equal(frameName(123456), "f-123456.jpg");
  assert.match(frameDirKey(null, "emulator-5554"), /^[0-9a-f]{8}$/);
  assert.notEqual(frameDirKey(null, "emulator-5554"), frameDirKey("orangepi", "emulator-5554"));

  const files = ["f-000005.jpg", "f-000001.jpg", "meta.json", "f-000003.jpg", "f-000004.jpg", "f-000002.jpg"];
  assert.deepEqual(pruneOldFrames(files, 3), ["f-000001.jpg", "f-000002.jpg"]);
  assert.deepEqual(pruneOldFrames(["f-000001.jpg", "f-000002.jpg"], 3), []);
});

test("captureInitialFrame converts adb screencap via ffmpeg into atomic f-000001.jpg + meta.json and ignores failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsd-init-"));
  const bin = join(dir, "bin");
  const outDir = join(dir, "frames");
  mkdirSync(bin);
  mkdirSync(outDir);

  writeFileSync(join(bin, "adb"), `#!/bin/sh
printf '%s\\n' "$@" > "$DIR/adb-args"
[ -n "$FAIL_ADB" ] && exit 1
printf 'FAKEPNG'
`);
  chmodSync(join(bin, "adb"), 0o755);

  writeFileSync(join(bin, "ffmpeg"), `#!/bin/sh
printf '%s\\n' "$@" > "$DIR/ffmpeg-args"
cat > "$DIR/ffmpeg-in"
[ -n "$FAIL_FFMPEG" ] && exit 1
printf '\\377\\330FAKEJPG\\377\\331'
`);
  chmodSync(join(bin, "ffmpeg"), 0o755);

  const env = { PATH: `${bin}:/usr/bin:/bin`, DIR: dir };
  const ok = captureInitialFrame({
    serial: "emulator-5554",
    outDir,
    maxSize: 1080,
    dims: { width: 1080, height: 2400 },
    env,
  });
  assert.equal(ok, true);
  assert.deepEqual(readFileSync(join(dir, "adb-args"), "utf8").trim().split("\n"), ["-s", "emulator-5554", "exec-out", "screencap", "-p"]);
  assert.equal(readFileSync(join(dir, "ffmpeg-in"), "utf8"), "FAKEPNG");
  const ffArgs = readFileSync(join(dir, "ffmpeg-args"), "utf8").trim().split("\n");
  assert.ok(ffArgs.includes("image2pipe") && ffArgs.includes("png") && ffArgs.includes("mjpeg") && ffArgs.includes("yuvj420p"));
  assert.ok(ffArgs.some(a => a.includes("scale='min(1080,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease")));
  assert.equal(existsSync(join(outDir, "f-000001.jpg")), true);
  assert.equal(existsSync(join(outDir, "f-000001.jpg.tmp")), false);
  const meta = JSON.parse(readFileSync(join(outDir, "meta.json"), "utf8"));
  assert.equal(meta.frame, "f-000001.jpg");
  assert.equal(meta.deviceWidth, 1080);
  assert.equal(meta.deviceHeight, 2400);

  // Failure returns false without throwing
  assert.equal(captureInitialFrame({
    serial: "emulator-5554",
    outDir: join(dir, "frames-fail"),
    maxSize: 1080,
    dims: { width: 1080, height: 2400 },
    env: { ...env, FAIL_ADB: "1" },
  }), false);
});

test("maxFrameSeq and pruneOldFrames protect newly written lower-numbered frames", () => {
  assert.equal(maxFrameSeq([]), 0);
  assert.equal(maxFrameSeq(["meta.json", "owner.txt", "f-000012.jpg", "f-000453.jpg", "f-000089.jpg"]), 453);

  const files = ["f-000089.jpg", "f-000448.jpg", "f-000449.jpg", "f-000450.jpg", "f-000451.jpg", "f-000452.jpg", "f-000453.jpg"];
  const pruned = pruneOldFrames(files, 6, "f-000089.jpg");
  assert.equal(pruned.includes("f-000089.jpg"), false);
  assert.deepEqual(pruned, []);

  const prunedUnprotected = pruneOldFrames(files, 6);
  assert.deepEqual(prunedUnprotected, ["f-000089.jpg"]);
});

test("streamHeaderLength and parseStreamHeader handle scrcpy v5 16-byte header, v4 4-byte header, and v3 12-byte header", () => {
  assert.equal(streamHeaderLength("5.1"), 16);
  assert.equal(streamHeaderLength("4.1"), 4);
  assert.equal(streamHeaderLength("4.0"), 4);
  assert.equal(streamHeaderLength("3.3.1"), 12);
  assert.equal(streamHeaderLength("2.7"), 12);

  // scrcpy 5.x: 4-byte codec_id + 12-byte size packet (0x80000000, width, height) + SPS payload
  const v5 = Buffer.alloc(20);
  v5.writeUInt32BE(0x68323634, 0);
  v5.writeUInt32BE(0x80000000, 4);
  v5.writeUInt32BE(322, 8);
  v5.writeUInt32BE(720, 12);
  v5.writeUInt32BE(0x00000001, 16);
  const p5 = parseStreamHeader(v5, "5.1");
  assert.deepEqual(p5.videoDims, { width: 322, height: 720 });
  assert.deepEqual([...p5.payload], [0x00, 0x00, 0x00, 0x01]);

  // scrcpy 4.x: 4-byte codec_id followed immediately by H.264 SPS NAL (00 00 00 01 67 ...)
  const v4 = Buffer.from([0x68, 0x32, 0x36, 0x34, 0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x2a]);
  const p4 = parseStreamHeader(v4, "4.1");
  assert.equal(p4.videoDims, null);
  assert.deepEqual([...p4.payload], [0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x2a]);

  // scrcpy 3.x: 4-byte codec_id + 4-byte width + 4-byte height + payload
  const v3 = Buffer.alloc(16);
  v3.writeUInt32BE(0x68323634, 0);
  v3.writeUInt32BE(864, 4);
  v3.writeUInt32BE(1920, 8);
  v3.writeUInt32BE(0x00000001, 12);
  const p3 = parseStreamHeader(v3, "3.1");
  assert.deepEqual(p3.videoDims, { width: 864, height: 1920 });
  assert.deepEqual([...p3.payload], [0x00, 0x00, 0x00, 0x01]);
});

test("extractH264Sps finds SPS NAL unit, detects changes, handles 3-byte start codes, and rejects truncated SPS", () => {
  const spsPortrait = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x2a, 0x8d, 0x00, 0x00, 0x00, 0x01, 0x68, 0xce]);
  const spsLandscape = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x2a, 0x99, 0x00, 0x00, 0x00, 0x01, 0x68, 0xce]);
  const sps3ByteTrailing = Buffer.from([0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x2a, 0x00, 0x00, 0x01]);
  const spsTruncated = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x2a]);
  const idrOnly = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  assert.equal(extractH264Sps(spsPortrait), "6742c02a8d");
  assert.equal(extractH264Sps(spsLandscape), "6742c02a99");
  assert.equal(extractH264Sps(sps3ByteTrailing), "6742c02a");
  assert.equal(extractH264Sps(spsTruncated), null);
  assert.notEqual(extractH264Sps(spsPortrait), extractH264Sps(spsLandscape));
  assert.equal(extractH264Sps(idrOnly), null);
});

test("buildFfmpegArgs omits nobuffer, uses probesize 4096, q:v 6, low_delay, and inserts videotoolbox before -f h264 only when hwaccel is true", () => {
  const sw = buildFfmpegArgs();
  assert.equal(sw.includes("-fflags"), false);
  assert.equal(sw.includes("nobuffer"), false);
  const probeIdx = sw.indexOf("-probesize");
  assert.ok(probeIdx >= 0 && sw[probeIdx + 1] === "4096");
  const qIdx = sw.indexOf("-q:v");
  assert.ok(qIdx >= 0 && sw[qIdx + 1] === "6");
  const flagsIdx = sw.indexOf("-flags");
  assert.ok(flagsIdx >= 0 && sw[flagsIdx + 1] === "low_delay");
  assert.equal(sw.includes("-hwaccel"), false);

  const hw = buildFfmpegArgs({ hwaccel: true });
  const hwIdx = hw.indexOf("-hwaccel");
  const fmtIdx = hw.indexOf("-f");
  assert.ok(hwIdx >= 0 && hw[hwIdx + 1] === "videotoolbox");
  assert.ok(hwIdx < fmtIdx && hw[fmtIdx + 1] === "h264");
  assert.equal(typeof hasVideoToolbox({ PATH: "" }), "boolean");
});

test("advanceFrameState + markFrameRendered require render after warmMs to promote and keep stableFrame pinned without render", () => {
  // Frame 1 arrives and is rendered -> starts warming (not yet warmReady)
  let s = advanceFrameState(undefined, { frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 });
  assert.equal(s.stableFrame, null);
  assert.equal(s.warmingFrame, null);
  assert.equal(s.warmReady, false);

  markFrameRendered(s, 1005, { warmMs: 120 });
  assert.equal(s.warmingFrame, "f-000001.jpg");
  assert.equal(s.warmingAt, 1005);
  assert.equal(s.warmReady, false);

  // Frame 2 arrives before warmMs -> does not promote, keeps f-000001.jpg warming
  s = advanceFrameState(s, { frame: "f-000002.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1050 });
  assert.equal(s.stableFrame, null);
  assert.equal(s.warmingFrame, "f-000001.jpg");
  assert.equal(s.warmingAt, 1005);
  assert.equal(s.warmReady, false);

  // Rendering frame 2 before warmMs must not overwrite warmingFrame or mark warmReady
  markFrameRendered(s, 1055, { warmMs: 120 });
  assert.equal(s.warmingFrame, "f-000001.jpg");
  assert.equal(s.warmingAt, 1005);
  assert.equal(s.warmReady, false);

  // Wall-clock passes >= warmMs WITHOUT render() running -> must NOT promote warmingFrame
  s = advanceFrameState(s, { frame: "f-000003.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1500 });
  assert.equal(s.stableFrame, null, "wall-clock alone never promotes without render()");
  assert.equal(s.warmingFrame, "f-000001.jpg");
  assert.equal(s.warmReady, false);

  // Once render() actually runs after warmMs, warmReady flips true and next advance promotes
  markFrameRendered(s, 1510, { warmMs: 120 });
  assert.equal(s.warmReady, true);
  s = advanceFrameState(s, { frame: "f-000004.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1530 });
  assert.equal(s.stableFrame, "f-000001.jpg");
  assert.equal(s.warmingFrame, null);
  assert.equal(s.warmingAt, null);
  assert.equal(s.warmReady, false);
  assert.equal(s.frame, "f-000004.jpg");

  // Window goes behind another window: render() stops running while pollFrame runs repeatedly
  for (let seq = 5; seq <= 20; seq++) {
    s = advanceFrameState(
      s,
      { frame: frameName(seq), deviceWidth: 1080, deviceHeight: 2400, at: 1530 + seq * 100 },
    );
  }
  assert.equal(s.stableFrame, "f-000001.jpg", "undecoded frames never overwrite stableFrame");
  assert.equal(s.warmingFrame, null);
  assert.equal(s.frame, "f-000020.jpg");
});

test("advanceFrameState expires stale stableFrame/warmingFrame beyond ringKeep and on sequence reset, and preserves state on same-frame metadata updates", () => {
  assert.equal(frameSeq("f-000042.jpg"), 42);
  assert.equal(frameSeq("f-1000000.jpg"), 1000000);
  assert.equal(frameSeq("meta.json"), null);

  let s = advanceFrameState(undefined, { frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }, { ringKeep: 90 });
  markFrameRendered(s, 1000, { warmMs: 120 });
  markFrameRendered(s, 1130, { warmMs: 120 });
  s = advanceFrameState(s, { frame: "f-000002.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1150 }, { ringKeep: 90 });
  assert.equal(s.stableFrame, "f-000001.jpg");

  // Same frame with updated metadata keeps stable/warming/warmReady intact
  markFrameRendered(s, 1160, { warmMs: 120 });
  const same = advanceFrameState(s, { frame: "f-000002.jpg", deviceWidth: 720, deviceHeight: 1600, ctrlReady: true, at: 1170 }, { ringKeep: 90 });
  assert.equal(same.stableFrame, "f-000001.jpg");
  assert.equal(same.warmingFrame, "f-000002.jpg");
  assert.equal(same.warmingAt, 1160);
  assert.equal(same.warmReady, false);
  assert.equal(same.deviceWidth, 720);
  assert.equal(same.ctrlReady, true);

  // Jump >= ringKeep frames ahead -> both stale stableFrame and stale warmingFrame are invalidated
  markFrameRendered(same, 1300, { warmMs: 120 });
  assert.equal(same.warmReady, true);
  const jumped = advanceFrameState(same, { frame: "f-000095.jpg", deviceWidth: 720, deviceHeight: 1600, at: 2000 }, { ringKeep: 90 });
  assert.equal(jumped.stableFrame, null, "stale stableFrame beyond ringKeep is invalidated");
  assert.equal(jumped.warmingFrame, null, "stale warmingFrame beyond ringKeep is discarded, not promoted");
  assert.equal(jumped.warmingAt, null);
  assert.equal(jumped.warmReady, false);
  assert.equal(jumped.frame, "f-000095.jpg");

  // Stream restart sequence reset (f-000500.jpg -> f-000001.jpg) invalidates both stableFrame and warmingFrame
  let r = advanceFrameState(undefined, { frame: "f-000500.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 3000 }, { ringKeep: FRAME_RING_KEEP });
  markFrameRendered(r, 3000, { warmMs: 120 });
  markFrameRendered(r, 3150, { warmMs: 120 });
  r = advanceFrameState(r, { frame: "f-000501.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 3160 }, { ringKeep: FRAME_RING_KEEP });
  markFrameRendered(r, 3170, { warmMs: 120 });
  markFrameRendered(r, 3310, { warmMs: 120 });
  assert.equal(r.stableFrame, "f-000500.jpg");
  assert.equal(r.warmingFrame, "f-000501.jpg");
  assert.equal(r.warmReady, true);

  const reset = advanceFrameState(r, { frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 3400 }, { ringKeep: FRAME_RING_KEEP });
  assert.equal(reset.stableFrame, null, "sequence reset clears old session stableFrame");
  assert.equal(reset.warmingFrame, null, "sequence reset clears old session warmingFrame");
  assert.equal(reset.warmReady, false);
  assert.deepEqual(reset.trail, [], "sequence reset clears old session trail");
  assert.equal(reset.frame, "f-000001.jpg");
});

test("advanceFrameState + visibleFrameLayers keep a monotonic rendered trail during continuous animation", () => {
  assert.equal(FRAME_TRAIL_MAX, 3);
  let s;
  for (let seq = 1; seq <= 6; seq++) {
    s = advanceFrameState(s, { frame: frameName(seq), deviceWidth: 1080, deviceHeight: 2400, at: 1000 + seq * 16 });
    assert.equal(s.rendered, false);
    markFrameRendered(s, 1000 + seq * 16, { warmMs: 120 });
    assert.equal(s.rendered, true);
  }
  assert.deepEqual(s.trail, ["f-000003.jpg", "f-000004.jpg", "f-000005.jpg"]);
  assert.deepEqual(visibleFrameLayers(s), [
    "f-000001.jpg",
    "f-000003.jpg",
    "f-000004.jpg",
    "f-000005.jpg",
    "f-000006.jpg",
  ]);

  // Same-frame metadata update preserves trail and rendered flag
  const same = advanceFrameState(s, { frame: "f-000006.jpg", deviceWidth: 1080, deviceHeight: 2400, ctrlReady: true, at: 1200 });
  assert.deepEqual(same.trail, ["f-000003.jpg", "f-000004.jpg", "f-000005.jpg"]);
  assert.equal(same.rendered, true);

  // Deduplication prefers higher/newer layers and collapses identical frames
  assert.deepEqual(
    visibleFrameLayers({
      stableFrame: "f-000001.jpg",
      warmingFrame: "f-000005.jpg",
      trail: ["f-000007.jpg", "f-000008.jpg", "f-000009.jpg"],
      frame: "f-000010.jpg",
    }),
    ["f-000001.jpg", "f-000005.jpg", "f-000007.jpg", "f-000008.jpg", "f-000009.jpg", "f-000010.jpg"],
  );
  assert.deepEqual(
    visibleFrameLayers({
      stableFrame: "f-000001.jpg",
      warmingFrame: "f-000001.jpg",
      trail: ["f-000001.jpg"],
      frame: "f-000001.jpg",
    }),
    ["f-000001.jpg"],
  );
});

test("unrendered frames do not pollute trail and ringKeep jump expires stale trail entries", () => {
  let s = advanceFrameState(undefined, { frame: "f-000001.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1000 }, { ringKeep: 90 });
  markFrameRendered(s, 1000, { warmMs: 120 });
  markFrameRendered(s, 1130, { warmMs: 120 });
  s = advanceFrameState(s, { frame: "f-000002.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 1140 }, { ringKeep: 90 });
  assert.equal(s.stableFrame, "f-000001.jpg");
  assert.deepEqual(s.trail, ["f-000001.jpg"]);

  // Advance frames 3..10 without calling markFrameRendered() (inactive window)
  for (let seq = 3; seq <= 10; seq++) {
    s = advanceFrameState(s, { frame: frameName(seq), deviceWidth: 1080, deviceHeight: 2400, at: 1140 + seq * 100 }, { ringKeep: 90 });
  }
  assert.equal(s.stableFrame, "f-000001.jpg");
  assert.deepEqual(s.trail, ["f-000001.jpg"], "unrendered frames never enter trail");
  assert.deepEqual(visibleFrameLayers(s), ["f-000001.jpg", "f-000010.jpg"]);

  // Jump >= ringKeep expires stale trail entries
  const jumped = advanceFrameState(s, { frame: "f-000100.jpg", deviceWidth: 1080, deviceHeight: 2400, at: 5000 }, { ringKeep: 90 });
  assert.equal(jumped.stableFrame, null);
  assert.deepEqual(jumped.trail, [], "stale trail entries beyond ringKeep are removed");
  assert.deepEqual(visibleFrameLayers(jumped), ["f-000100.jpg"]);
});
