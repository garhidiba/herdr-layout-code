// node --test mods/vscode-device/test/pointer.test.mjs — embedded screen aspect-ratio fitting, pointer-to-device
// coordinate mapping, tap/swipe gesture classification, and scroll wheel to swipe translation.
import test from "node:test";
import assert from "node:assert/strict";
import { fitStageSize, targetMaxSize, mapPointerToDevice, classifyGesture, scrollToSwipe } from "../pointer.js";

test("fitStageSize preserves device aspect ratio within maxWidth and maxHeight", () => {
  // Portrait 1080x2400 inside 320x420 -> height-limited: width = round(420 * 1080 / 2400) = 189
  assert.deepEqual(
    fitStageSize({ deviceWidth: 1080, deviceHeight: 2400, maxWidth: 320, maxHeight: 420 }),
    { width: 189, height: 420 },
  );
  // Landscape 2400x1080 inside 320x420 -> width-limited: height = round(320 * 1080 / 2400) = 144
  assert.deepEqual(
    fitStageSize({ deviceWidth: 2400, deviceHeight: 1080, maxWidth: 320, maxHeight: 420 }),
    { width: 320, height: 144 },
  );
  // Missing dimensions fall back to 9:19.5 phone ratio
  const fallback = fitStageSize({ deviceWidth: 0, deviceHeight: 0, maxWidth: 300, maxHeight: 390 });
  assert.equal(fallback.height, 390);
  assert.equal(fallback.width, 180);
});

test("mapPointerToDevice scales local coordinates into clamped integer device pixels", () => {
  const bounds = { x: 10, y: 20, width: 200, height: 400 };
  assert.deepEqual(mapPointerToDevice({ x: 100, y: 200 }, bounds, 1080, 2160), { x: 540, y: 1080 });
  assert.deepEqual(mapPointerToDevice({ x: -15, y: 500 }, bounds, 1080, 2160), { x: 0, y: 2160 });
  assert.equal(mapPointerToDevice(null, bounds, 1080, 2160), null);
  assert.equal(mapPointerToDevice({ x: 10, y: 10 }, { width: 0, height: 400 }, 1080, 2160), null);
  assert.equal(mapPointerToDevice({ x: 10, y: 10 }, bounds, 0, 2160), null);
});

test("classifyGesture returns tap below 10px local travel and swipe at or above 10px", () => {
  const down = { localX: 100, localY: 200, deviceX: 540, deviceY: 1200, at: 1000 };
  const near = { localX: 106, localY: 207, deviceX: 572, deviceY: 1242, at: 1050 }; // hypot(6,7) = 9.22 < 10
  assert.deepEqual(classifyGesture(down, near), { kind: "tap", x: 572, y: 1242 });

  const far = { localX: 100, localY: 250, deviceX: 540, deviceY: 1500, at: 1220 }; // hypot(0,50) = 50 >= 10
  assert.deepEqual(classifyGesture(down, far), {
    kind: "swipe",
    x1: 540,
    y1: 1200,
    x2: 540,
    y2: 1500,
    durationMs: 220,
  });

  // Duration is clamped to [80, 1000]
  const fast = { localX: 120, localY: 200, deviceX: 648, deviceY: 1200, at: 1010 };
  assert.equal(classifyGesture(down, fast).durationMs, 80);
  const slow = { localX: 120, localY: 200, deviceX: 648, deviceY: 1200, at: 4500 };
  assert.equal(classifyGesture(down, slow).durationMs, 1000);
});

test("scrollToSwipe turns vertical scroll wheel events into clamped device swipes", () => {
  const bounds = { x: 0, y: 0, width: 200, height: 400 };
  const down = scrollToSwipe(
    { delta: { x: 0, y: -40 }, local_position: { x: 100, y: 200 }, bounds },
    1080,
    2400,
  );
  assert.ok(down);
  assert.equal(down.x1, 540);
  assert.equal(down.x2, 540);
  assert.ok(down.y2 < down.y1, "negative delta.y swipes upward to scroll content down");
  assert.ok(down.durationMs >= 80 && down.durationMs <= 200);

  const up = scrollToSwipe(
    { delta: { x: 0, y: 40 }, local_position: { x: 100, y: 200 }, bounds },
    1080,
    2400,
  );
  assert.ok(up.y2 > up.y1, "positive delta.y swipes downward to scroll content up");
  assert.equal(scrollToSwipe({ delta: { x: 0, y: 0 }, local_position: { x: 100, y: 200 }, bounds }, 1080, 2400), null);
});

test("targetMaxSize snaps longest logical side * dpr into 4 resolution buckets", () => {
  // Bucket 1: longest * dpr <= 800 -> 720
  assert.equal(targetMaxSize(180, 350), 720);
  assert.equal(targetMaxSize(180, 400), 720);
  // Bucket 2: 800 < longest * dpr <= 1200 -> 1080
  assert.equal(targetMaxSize(180, 401), 1080);
  assert.equal(targetMaxSize(270, 600), 1080);
  // Bucket 3: 1200 < longest * dpr <= 1600 -> 1440
  assert.equal(targetMaxSize(270, 601), 1440);
  assert.equal(targetMaxSize(360, 800), 1440);
  // Bucket 4: longest * dpr > 1600 -> 1920
  assert.equal(targetMaxSize(360, 801), 1920);
  assert.equal(targetMaxSize(600, 1200), 1920);
  // Landscape uses the longest side (width)
  assert.equal(targetMaxSize(700, 320), 1440);
  // Custom dpr
  assert.equal(targetMaxSize(500, 900, 1), 1080);
  // Invalid or missing dimensions default to 1080
  assert.equal(targetMaxSize(0, 400), 1080);
  assert.equal(targetMaxSize(300, 0), 1080);
  assert.equal(targetMaxSize(null, undefined), 1080);
  assert.equal(targetMaxSize(NaN, 500), 1080);
});
