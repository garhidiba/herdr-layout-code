// node --test mods/vscode-device/test/scrcpy-control.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { encodeKeycode, encodeTouch, encodeScroll, encodeControlMessage } from "../scrcpy-control.js";

test("encodeKeycode builds 14-byte big-endian INJECT_KEYCODE packet", () => {
  const pkt = encodeKeycode({ action: "down", keycode: 4, repeat: 0, metastate: 0 });
  assert.equal(pkt.length, 14);
  const dv = new DataView(pkt.buffer);
  assert.equal(dv.getUint8(0), 0);
  assert.equal(dv.getUint8(1), 0);
  assert.equal(dv.getInt32(2, false), 4);
  assert.equal(dv.getInt32(6, false), 0);
  assert.equal(dv.getInt32(10, false), 0);

  const up = encodeKeycode({ action: "up", keycode: 26 });
  assert.equal(new DataView(up.buffer).getUint8(1), 1);
  assert.equal(new DataView(up.buffer).getInt32(2, false), 26);
});

test("encodeTouch builds 32-byte big-endian INJECT_TOUCH_EVENT packets for down, move, and up", () => {
  const down = encodeTouch({ action: "down", x: 540, y: 1200, width: 1080, height: 2400 });
  assert.equal(down.length, 32);
  let dv = new DataView(down.buffer);
  assert.equal(dv.getUint8(0), 2);
  assert.equal(dv.getUint8(1), 0);
  assert.equal(dv.getBigInt64(2, false), -2n);
  assert.equal(dv.getInt32(10, false), 540);
  assert.equal(dv.getInt32(14, false), 1200);
  assert.equal(dv.getUint16(18, false), 1080);
  assert.equal(dv.getUint16(20, false), 2400);
  assert.equal(dv.getUint16(22, false), 0xffff);
  assert.equal(dv.getUint32(24, false), 1);
  assert.equal(dv.getUint32(28, false), 1);

  const move = encodeTouch({ action: "move", x: 600, y: 900, width: 1080, height: 2400 });
  dv = new DataView(move.buffer);
  assert.equal(dv.getUint8(1), 2);
  assert.equal(dv.getUint16(22, false), 0xffff);

  const up = encodeTouch({ action: "up", x: 600, y: 900, width: 1080, height: 2400, buttons: 0 });
  dv = new DataView(up.buffer);
  assert.equal(dv.getUint8(1), 1);
  assert.equal(dv.getUint16(22, false), 0);
  assert.equal(dv.getUint32(28, false), 0);
});

test("encodeScroll builds 21-byte big-endian INJECT_SCROLL_EVENT packet with clamped signed fixed-point", () => {
  const pkt = encodeScroll({ x: 500, y: 1000, width: 1080, height: 2400, hscroll: 0.5, vscroll: -2.0 });
  assert.equal(pkt.length, 21);
  const dv = new DataView(pkt.buffer);
  assert.equal(dv.getUint8(0), 3);
  assert.equal(dv.getInt32(1, false), 500);
  assert.equal(dv.getInt32(5, false), 1000);
  assert.equal(dv.getUint16(9, false), 1080);
  assert.equal(dv.getUint16(11, false), 2400);
  assert.equal(dv.getInt16(13, false), Math.round(0.5 * 32767));
  assert.equal(dv.getInt16(15, false), -32767);
  assert.equal(dv.getUint32(17, false), 0);
});

test("encodeControlMessage dispatches touch, scroll, and key messages", () => {
  const dims = { width: 1080, height: 2400 };
  const t = encodeControlMessage({ type: "touch", action: "up", x: 10, y: 20 }, dims);
  assert.equal(t.length, 1);
  assert.equal(t[0].length, 32);
  assert.equal(new DataView(t[0].buffer).getUint32(28, false), 0);

  const s = encodeControlMessage({ type: "scroll", x: 100, y: 200, v: -0.25 }, dims);
  assert.equal(s.length, 1);
  assert.equal(s[0].length, 21);

  const k = encodeControlMessage({ type: "key", keycode: 3 }, dims);
  assert.equal(k.length, 2);
  assert.equal(new DataView(k[0].buffer).getUint8(1), 0);
  assert.equal(new DataView(k[1].buffer).getUint8(1), 1);
});
