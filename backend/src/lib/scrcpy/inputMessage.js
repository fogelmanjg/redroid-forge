'use strict';

// Input from the expanded viewer (browser -> server, JSON over its WebSocket) -> one scrcpy control
// call (#45). Everything the page sends is checked here: an unknown type or an out-of-range field is
// dropped (null), never passed on. The page is trusted no more than any other client.
//
//   { type: 'touch', action: 'down'|'move'|'up', x, y, screenWidth, screenHeight, pointerId? }
//        pointerId 0..9 = that finger of a multi-touch gesture; absent = the single generic finger
//        (mouse and pen, as before)
//   { type: 'scroll', x, y, screenWidth, screenHeight, hscroll, vscroll }   (mouse wheel)
//   { type: 'key', action: 'down'|'up', keycode, metastate?, repeat? }
//   { type: 'text', text }        committed text (soft keyboard, characters with no key of their own)
//   { type: 'paste', text }       the browser's clipboard, pasted on the device (Ctrl+V)
//   { type: 'rotate' }

const protocol = require('./protocol');

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isNum = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

function position(m) {
  if (!isInt(m.screenWidth, 1, 65535) || !isInt(m.screenHeight, 1, 65535)) return null;
  if (!isInt(m.x, -65535, 131070) || !isInt(m.y, -65535, 131070)) return null;
  return { x: m.x, y: m.y, screenWidth: m.screenWidth, screenHeight: m.screenHeight };
}

// -> { method, args } for controlSocket, or null.
function toControl(m) {
  if (!m || typeof m !== 'object') return null;
  switch (m.type) {
    case 'touch': {
      const action = protocol.MOTION_ACTION[String(m.action || '').toUpperCase()];
      const pos = position(m);
      if (action === undefined || !pos) return null;
      let pointerId = protocol.POINTER_ID_GENERIC_FINGER;
      if (m.pointerId !== undefined) {
        if (!isInt(m.pointerId, 0, protocol.MAX_FINGERS - 1)) return null;
        pointerId = BigInt(m.pointerId);
      }
      return { method: 'sendTouch', args: { action, ...pos, pointerId } };
    }
    case 'scroll': {
      const pos = position(m);
      if (!pos || !isNum(m.hscroll ?? 0, -16, 16) || !isNum(m.vscroll ?? 0, -16, 16)) return null;
      return { method: 'sendScroll', args: { ...pos, hscroll: m.hscroll || 0, vscroll: m.vscroll || 0 } };
    }
    case 'key': {
      const action = protocol.KEY_ACTION[String(m.action || '').toUpperCase()];
      if (action === undefined || !isInt(m.keycode, 0, 400)) return null;
      const metastate = m.metastate ?? 0;
      const repeat = m.repeat ?? 0;
      if (!isInt(metastate, 0, 0x7fffffff) || !isInt(repeat, 0, 10000)) return null;
      return { method: 'sendKey', args: { action, keycode: m.keycode, metastate, repeat } };
    }
    case 'text':
      if (typeof m.text !== 'string' || m.text.length === 0 || m.text.length > 300) return null;
      return { method: 'sendText', args: m.text };
    case 'paste':
      if (typeof m.text !== 'string' || m.text.length === 0 || m.text.length > protocol.CLIPBOARD_MAX_BYTES) return null;
      return { method: 'sendClipboard', args: { text: m.text, paste: true } };
    case 'rotate':
      return { method: 'sendRotate', args: undefined };
    default:
      return null;
  }
}

module.exports = { toControl };
