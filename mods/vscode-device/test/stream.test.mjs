// node --test mods/vscode-device/test/stream.test.mjs — pure helpers for iOS Simulator streaming (stream-ios.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseArgs,
  buildIosFfmpegArgs,
  classifyCaptureError,
  buildRemoteCaptureCmd,
  sshAddress,
} from "../bin/stream-ios.mjs";

test("parseArgs parses required and optional iOS stream flags with clamping", () => {
  assert.deepEqual(
    parseArgs(["--udid", "SIM-123", "--out-dir", "/tmp/frames"]),
    { udid: "SIM-123", outDir: "/tmp/frames", interval: 150, maxSize: 1080, fps: 24 },
  );

  assert.deepEqual(
    parseArgs([
      "--udid", "SIM-456",
      "--out-dir", "/tmp/out",
      "--interval", "10",
      "--title", "iPhone 16 Pro",
      "--max-size", "32",
      "--fps", "120",
      "--ssh-target", "dev@mac-mini:2222",
    ]),
    {
      udid: "SIM-456",
      outDir: "/tmp/out",
      interval: 50,
      title: "iPhone 16 Pro",
      maxSize: 64,
      fps: 60,
      sshTarget: "dev@mac-mini:2222",
    },
  );

  assert.equal(parseArgs(["--udid", "SIM-1", "--out-dir", "/tmp/x", "--fps", "-5"]).fps, 1);
  assert.throws(() => parseArgs(["--udid", "SIM-1"]), /Usage:/);
  assert.throws(() => parseArgs(["--out-dir", "/tmp/x"]), /Usage:/);
});

test("buildIosFfmpegArgs produces low-delay H.264 -> MJPEG args with optional videotoolbox hwaccel", () => {
  const sw = buildIosFfmpegArgs();
  assert.equal(sw.includes("-hwaccel"), false);
  assert.equal(sw.includes("-fflags"), false);
  assert.equal(sw.includes("nobuffer"), false);
  const probeIdx = sw.indexOf("-probesize");
  assert.ok(probeIdx >= 0 && sw[probeIdx + 1] === "32768");
  assert.ok(sw.includes("-flags") && sw.includes("low_delay"));
  assert.ok(sw.includes("-f") && sw.includes("h264") && sw.includes("mjpeg"));
  assert.equal(sw.at(-1), "pipe:1");

  const hw = buildIosFfmpegArgs({ hwaccel: true });
  const hwIdx = hw.indexOf("-hwaccel");
  const h264Idx = hw.indexOf("-f");
  assert.ok(hwIdx >= 0 && hw[hwIdx + 1] === "videotoolbox");
  assert.ok(hwIdx < h264Idx, "-hwaccel videotoolbox must precede -f h264");
});

test("classifyCaptureError maps sim-capture stderr prefixes to error categories", () => {
  assert.equal(classifyCaptureError(""), null);
  assert.equal(classifyCaptureError(null), null);
  assert.equal(classifyCaptureError("ERR_PERMISSION: Screen Recording denied"), "permission");
  assert.equal(classifyCaptureError("ERR_NO_WINDOW: No matching Simulator window found"), "no_window");
  assert.equal(classifyCaptureError("ERR_ENCODER: VTCompressionSessionCreate failed"), "encoder");
  assert.equal(classifyCaptureError("ERR_CAPTURE: failed to start"), "capture");
  assert.equal(classifyCaptureError("ERR_STREAM: disconnected"), "stream");
  assert.equal(classifyCaptureError("unexpected failure"), "unknown");
});

test("buildRemoteCaptureCmd passes dynamic values positionally without shell interpolation", () => {
  const dirtyTitle = "iPhone 16 Pro'; rm -rf /; $(whoami)";
  const cmd = buildRemoteCaptureCmd({
    title: dirtyTitle,
    maxSize: 900,
    fps: 30,
    sha256: "deadbeef1234",
  });

  assert.equal(cmd[0], "sh");
  assert.equal(cmd[1], "-c");
  const script = cmd[2];
  assert.equal(cmd[3], "herdr-vscode");
  assert.deepEqual(cmd.slice(4), ["deadbeef1234", "900", "30", dirtyTitle]);

  assert.equal(script.includes(dirtyTitle), false);
  assert.equal(script.includes("deadbeef1234"), false);
  assert.equal(script.includes("900"), false);
  assert.ok(script.includes("$HOME/.cache/herdr-vscode"));
  assert.ok(script.includes("sim-capture.sha256"));
  assert.ok(script.includes("swiftc -O -parse-as-library"));
  assert.ok(script.includes("codesign --force --sign -"));
  assert.ok(script.includes('exec "$BIN"'));
});

test("sshAddress splits optional host:port", () => {
  assert.deepEqual(sshAddress("dev@10.0.0.5:2222"), ["-p", "2222", "dev@10.0.0.5"]);
  assert.deepEqual(sshAddress("mac-mini"), ["mac-mini"]);
});

test("stream-android and stream-ios run main() when invoked via symlink", () => {
  const binDir = dirname(fileURLToPath(new URL("../bin/stream-android.mjs", import.meta.url)));
  const tempRoot = mkdtempSync(join(tmpdir(), "vsd-symlink-"));
  try {
    const linkedBin = join(tempRoot, "bin");
    symlinkSync(binDir, linkedBin);
    for (const file of ["stream-android.mjs", "stream-ios.mjs"]) {
      const res = spawnSync(process.execPath, [join(linkedBin, file)], { encoding: "utf8" });
      assert.equal(res.status, 1, `${file} exited with ${res.status}`);
      assert.match(res.stderr, /Usage:/, `${file} stderr: ${res.stderr}`);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
