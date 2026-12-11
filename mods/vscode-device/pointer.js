// Pure geometry and gesture helpers for the embedded device screen stage (no Herdr imports).

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Fits a device screen inside maxWidth x maxHeight while preserving its aspect ratio.
export function fitStageSize({ deviceWidth, deviceHeight, maxWidth, maxHeight }) {
  const dw = deviceWidth > 0 ? deviceWidth : 9;
  const dh = deviceHeight > 0 ? deviceHeight : 19.5;
  const mw = Math.max(1, maxWidth || 240);
  const mh = Math.max(1, maxHeight || 420);
  const scale = Math.min(mw / dw, mh / dh);
  return {
    width: Math.max(1, Math.round(dw * scale)),
    height: Math.max(1, Math.round(dh * scale)),
  };
}

// Snaps the longest physical display dimension to 4 scrcpy max_size buckets to avoid frequent stream restarts.
export function targetMaxSize(fitWidth, fitHeight, dpr = 2) {
  if (!Number.isFinite(fitWidth) || !Number.isFinite(fitHeight) || fitWidth <= 0 || fitHeight <= 0) {
    return 1080;
  }
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 2;
  const longest = Math.max(fitWidth, fitHeight) * scale;
  if (longest <= 800) return 720;
  if (longest <= 1200) return 1080;
  if (longest <= 1600) return 1440;
  return 1920;
}

// Maps an element-local pointer position and its bounds into clamped integer device coordinates.
export function mapPointerToDevice(localPosition, bounds, deviceWidth, deviceHeight) {
  if (!localPosition || !bounds) return null;
  if (!(bounds.width > 0) || !(bounds.height > 0)) return null;
  if (!(deviceWidth > 0) || !(deviceHeight > 0)) return null;
  const rx = clamp(localPosition.x / bounds.width, 0, 1);
  const ry = clamp(localPosition.y / bounds.height, 0, 1);
  return {
    x: Math.round(rx * deviceWidth),
    y: Math.round(ry * deviceHeight),
  };
}

// Classifies a press-and-release pair as a tap (< thresholdPx local travel) or a swipe.
export function classifyGesture(down, up, { thresholdPx = 10 } = {}) {
  if (!down || !up) return null;
  const dist = Math.hypot(up.localX - down.localX, up.localY - down.localY);
  if (dist < thresholdPx) {
    return { kind: "tap", x: up.deviceX, y: up.deviceY };
  }
  return {
    kind: "swipe",
    x1: down.deviceX,
    y1: down.deviceY,
    x2: up.deviceX,
    y2: up.deviceY,
    durationMs: clamp(Math.round((up.at ?? 0) - (down.at ?? 0)), 80, 1000),
  };
}

// Translates a vertical scroll wheel event into a short vertical swipe centered near the pointer.
export function scrollToSwipe(event, deviceWidth, deviceHeight) {
  const dy = event?.delta?.y ?? 0;
  if (!dy || Math.abs(dy) < 0.5) return null;
  if (!(deviceWidth > 0) || !(deviceHeight > 0)) return null;
  const pt = mapPointerToDevice(event.local_position, event.bounds, deviceWidth, deviceHeight)
    ?? { x: Math.round(deviceWidth / 2), y: Math.round(deviceHeight / 2) };
  const step = clamp(Math.round(Math.abs(dy) * 6), Math.round(deviceHeight * 0.06), Math.round(deviceHeight * 0.35));
  const sign = dy > 0 ? 1 : -1;
  const half = Math.round(step / 2);
  const y1 = clamp(pt.y - sign * half, 0, deviceHeight);
  const y2 = clamp(pt.y + sign * half, 0, deviceHeight);
  if (y1 === y2) return null;
  return { x1: pt.x, y1, x2: pt.x, y2, durationMs: 120 };
}
