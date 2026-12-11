// Pure scrcpy v2+ binary control protocol encoders (no Herdr or Node-only imports).
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const TOUCH_ACTIONS = { down: 0, up: 1, move: 2 };
const KEY_ACTIONS = { down: 0, up: 1 };

export function encodeKeycode({ action = "down", keycode, repeat = 0, metastate = 0 }) {
  const buf = new Uint8Array(14);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, 0); // INJECT_KEYCODE
  dv.setUint8(1, typeof action === "number" ? action : (KEY_ACTIONS[action] ?? 0));
  dv.setInt32(2, keycode | 0, false);
  dv.setInt32(6, repeat | 0, false);
  dv.setInt32(10, metastate | 0, false);
  return buf;
}

export function encodeTouch({
  action = "down",
  pointerId = -2n,
  x = 0,
  y = 0,
  width = 1080,
  height = 2400,
  pressure,
  actionButton = 1,
  buttons = 1,
}) {
  const act = typeof action === "number" ? action : (TOUCH_ACTIONS[action] ?? 0);
  const p = pressure ?? (act === 1 ? 0 : 0xffff);
  const buf = new Uint8Array(32);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, 2); // INJECT_TOUCH_EVENT
  dv.setUint8(1, act);
  dv.setBigInt64(2, BigInt(pointerId), false);
  dv.setInt32(10, Math.round(x), false);
  dv.setInt32(14, Math.round(y), false);
  dv.setUint16(18, clamp(Math.round(width), 1, 0xffff), false);
  dv.setUint16(20, clamp(Math.round(height), 1, 0xffff), false);
  dv.setUint16(22, clamp(Math.round(p), 0, 0xffff), false);
  dv.setUint32(24, actionButton >>> 0, false);
  dv.setUint32(28, buttons >>> 0, false);
  return buf;
}

export function encodeScroll({
  x = 0,
  y = 0,
  width = 1080,
  height = 2400,
  hscroll = 0,
  vscroll = 0,
  buttons = 0,
}) {
  const buf = new Uint8Array(21);
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, 3); // INJECT_SCROLL_EVENT
  dv.setInt32(1, Math.round(x), false);
  dv.setInt32(5, Math.round(y), false);
  dv.setUint16(9, clamp(Math.round(width), 1, 0xffff), false);
  dv.setUint16(11, clamp(Math.round(height), 1, 0xffff), false);
  dv.setInt16(13, Math.round(clamp(hscroll, -1, 1) * 32767), false);
  dv.setInt16(15, Math.round(clamp(vscroll, -1, 1) * 32767), false);
  dv.setUint32(17, buttons >>> 0, false);
  return buf;
}

// Dispatches a JSON control message into one or more binary scrcpy packets.
export function encodeControlMessage(msg, dims = { width: 1080, height: 2400 }) {
  if (!msg || typeof msg !== "object") return [];
  const width = dims?.width || 1080;
  const height = dims?.height || 2400;
  if (msg.type === "touch") {
    const act = msg.action ?? "down";
    const up = act === "up" || act === 1;
    return [encodeTouch({
      action: act,
      pointerId: msg.pointerId ?? -2n,
      x: msg.x ?? 0,
      y: msg.y ?? 0,
      width: msg.width ?? width,
      height: msg.height ?? height,
      pressure: msg.pressure ?? (up ? 0 : 0xffff),
      actionButton: msg.actionButton ?? 1,
      buttons: msg.buttons ?? (up ? 0 : 1),
    })];
  }
  if (msg.type === "scroll") {
    return [encodeScroll({
      x: msg.x ?? Math.round(width / 2),
      y: msg.y ?? Math.round(height / 2),
      width: msg.width ?? width,
      height: msg.height ?? height,
      hscroll: msg.h ?? msg.hscroll ?? 0,
      vscroll: msg.v ?? msg.vscroll ?? 0,
      buttons: msg.buttons ?? 0,
    })];
  }
  if (msg.type === "key") {
    if (!Number.isFinite(msg.keycode)) return [];
    if (msg.action !== undefined) {
      return [encodeKeycode({ action: msg.action, keycode: msg.keycode, repeat: msg.repeat ?? 0, metastate: msg.metastate ?? 0 })];
    }
    return [
      encodeKeycode({ action: "down", keycode: msg.keycode }),
      encodeKeycode({ action: "up", keycode: msg.keycode }),
    ];
  }
  return [];
}
