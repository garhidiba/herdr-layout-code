// Pure frame-pipeline helpers shared by the stream workers (Node.js) and the Devices view (QuickJS):
// JPEG SOI/EOI framing, SOF dimension parsing, wm size / scrcpy version parsing, frame naming, and retention.

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const FRAME_RING_KEEP = 90;
export const FRAME_TRAIL_MAX = 3;

// FNV-1a over UTF-8 bytes without TextEncoder (Herdr's QuickJS has none).
export function fnv(text) {
  let h = 0x811c9dc5;
  const s = encodeURIComponent(text);
  for (let i = 0; i < s.length; i++) {
    const c = s[i] === "%" ? parseInt(s.slice(i + 1, i + 3), 16) : s.charCodeAt(i);
    if (s[i] === "%") i += 2;
    h = Math.imul(h ^ c, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const frameDirKey = (machine, serial) => fnv(`${machine ?? ""}\u0000${serial}`);
export const frameName = (seq) => `f-${String(seq).padStart(6, "0")}.jpg`;
export const frameRelPath = (key, file) => `mods/vscode-device/.frames/${key}/${file}`;

// Returns a push(chunk) function that emits complete JPEG frames (FF D8 .. FF D9) across arbitrary chunk splits.
export function createJpegSplitter(onFrame, { maxBytes = MAX_FRAME_BYTES } = {}) {
  let buf = new Uint8Array(0);
  let len = 0;

  const ensure = (need) => {
    if (need <= buf.length) return;
    let cap = Math.max(4096, buf.length * 2);
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(buf.subarray(0, len), 0);
    buf = next;
  };

  const findMarker = (b1, b2, from, end) => {
    for (let i = from; i + 1 < end; i++) {
      if (buf[i] === b1 && buf[i + 1] === b2) return i;
    }
    return -1;
  };

  return function push(chunk) {
    if (!chunk || chunk.length === 0) return;
    ensure(len + chunk.length);
    buf.set(chunk, len);
    len += chunk.length;

    let pos = 0;
    for (;;) {
      const soi = findMarker(0xff, 0xd8, pos, len);
      if (soi === -1) {
        // Keep a trailing 0xFF in case 0xD8 arrives at the start of the next chunk.
        pos = len > 0 && buf[len - 1] === 0xff ? len - 1 : len;
        break;
      }
      const eoi = findMarker(0xff, 0xd9, soi + 2, len);
      if (eoi === -1) {
        pos = len - soi > maxBytes ? len : soi;
        break;
      }
      onFrame(buf.slice(soi, eoi + 2));
      pos = eoi + 2;
    }

    if (pos > 0) {
      const rem = len - pos;
      if (rem > 0) buf.copyWithin(0, pos, len);
      len = rem;
    }
  };
}

// Parses width and height from a JPEG buffer's SOF0/SOF1/SOF2 marker segment.
export function parseJpegSize(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) return null;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= bytes.length) return null;
    const segLen = (bytes[i] << 8) | bytes[i + 1];
    if (segLen < 2 || i + segLen > bytes.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 7) return null;
      const height = (bytes[i + 3] << 8) | bytes[i + 4];
      const width = (bytes[i + 5] << 8) | bytes[i + 6];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += segLen;
  }
  return null;
}

// Parses `adb shell wm size` output; prefers Override size over Physical size.
export function parseWmSize(stdout) {
  const text = String(stdout ?? "");
  const override = /Override size:\s*(\d+)x(\d+)/i.exec(text);
  const physical = /Physical size:\s*(\d+)x(\d+)/i.exec(text);
  const m = override ?? physical;
  if (!m) return null;
  const width = Number(m[1]), height = Number(m[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

// Parses the version token from the first line of `scrcpy --version`.
export function parseScrcpyVersion(stdout) {
  const first = String(stdout ?? "").split(/\r?\n/)[0] ?? "";
  const m = /^scrcpy\s+([0-9]+(?:\.[0-9]+)*)/i.exec(first.trim());
  return m ? m[1] : null;
}

// Returns the highest numeric sequence N from `f-NNNNNN.jpg` filenames, or 0 if none.
export function maxFrameSeq(files) {
  let max = 0;
  for (const f of files ?? []) {
    const m = /^f-(\d+)\.jpg$/.exec(f);
    if (m) {
      const n = Number(m[1]);
      if (n > max) max = n;
    }
  }
  return max;
}

// Returns the older `f-*.jpg` filenames to delete so at most `keep` newest frames remain, never deleting `protect`.
export function pruneOldFrames(files, keep = 3, protect = null) {
  const frames = (files ?? []).filter((f) => /^f-\d+\.jpg$/.test(f)).sort();
  if (frames.length <= keep) return [];
  return frames.slice(0, frames.length - keep).filter((f) => f !== protect);
}

export const frameSeq = (file) => {
  const m = /^f-(\d+)\.jpg$/.exec(String(file ?? ""));
  return m ? Number(m[1]) : null;
};

function isFrameStale(file, nextSeq, ringKeep) {
  if (!file || nextSeq == null) return false;
  const seq = frameSeq(file);
  return seq != null && (nextSeq < seq || nextSeq - seq >= ringKeep);
}

// Marks the current frame as delivered to GPUI's render pass; locks it as the warming candidate if none is active,
// or marks an existing warming candidate ready for promotion once warmMs has elapsed by a subsequent render().
export function markFrameRendered(state, now = Date.now(), { warmMs = 120 } = {}) {
  if (!state?.frame) return state;
  state.rendered = true;
  if (!state.warmingFrame && state.frame !== state.stableFrame) {
    state.warmingFrame = state.frame;
    state.warmingAt = now;
    state.warmReady = false;
  } else if (state.warmingFrame && state.warmingAt != null && now - state.warmingAt >= warmMs) {
    state.warmReady = true;
  }
  return state;
}

// Advances frame display state without overwriting stableFrame/warmingFrame with undecoded frames,
// while preserving a bounded monotonic trail of previously rendered frames underneath the newest frame.
export function advanceFrameState(prev, parsed, { ringKeep = FRAME_RING_KEEP, trailMax = FRAME_TRAIL_MAX } = {}) {
  let stableFrame = prev?.stableFrame ?? null;
  let warmingFrame = prev?.warmingFrame ?? null;
  let warmingAt = prev?.warmingAt ?? null;
  let warmReady = Boolean(prev?.warmReady);
  if (prev && parsed.frame === prev.frame) {
    const trail = Array.isArray(prev.trail) ? prev.trail.slice() : [];
    return { ...parsed, stableFrame, warmingFrame, warmingAt, warmReady, trail, rendered: Boolean(prev.rendered) };
  }
  const nextSeq = frameSeq(parsed.frame);
  let trail = (prev?.trail ?? []).filter((f) => f && f !== parsed.frame && !isFrameStale(f, nextSeq, ringKeep));
  if (prev?.rendered === true && prev.frame && prev.frame !== parsed.frame && !isFrameStale(prev.frame, nextSeq, ringKeep)) {
    trail = trail.filter((f) => f !== prev.frame);
    trail.push(prev.frame);
  }
  if (trail.length > trailMax) {
    trail = trailMax > 0 ? trail.slice(-trailMax) : [];
  }
  if (isFrameStale(stableFrame, nextSeq, ringKeep)) {
    stableFrame = null;
  }
  if (isFrameStale(warmingFrame, nextSeq, ringKeep)) {
    warmingFrame = null;
    warmingAt = null;
    warmReady = false;
  } else if (warmingFrame && warmReady) {
    stableFrame = warmingFrame;
    warmingFrame = null;
    warmingAt = null;
    warmReady = false;
  }
  return { ...parsed, stableFrame, warmingFrame, warmingAt, warmReady, trail, rendered: false };
}

// Returns bottom-to-top deduplicated frame layers, preferring higher (newer) layers when a frame appears more than once.
export function visibleFrameLayers(meta) {
  const raw = [meta?.stableFrame, meta?.warmingFrame, ...(meta?.trail ?? []), meta?.frame];
  const seen = new Set();
  const rev = [];
  for (let i = raw.length - 1; i >= 0; i--) {
    const file = raw[i];
    if (!file || seen.has(file)) continue;
    seen.add(file);
    rev.push(file);
  }
  return rev.reverse();
}
