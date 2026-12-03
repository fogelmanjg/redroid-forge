// #45: full control from the expanded viewer -- input validation, the new scrcpy control messages,
// and the WebSocket message size cap.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const protocol = require('../src/lib/scrcpy/protocol');
const { toControl } = require('../src/lib/scrcpy/inputMessage');
const wsServer = require('../src/lib/wsServer');

const POS = { x: 100, y: 200, screenWidth: 720, screenHeight: 1280 };

test('touch: no pointerId = the generic finger (as before); 0..9 = that finger; out of range dropped', () => {
  assert.equal(toControl({ type: 'touch', action: 'down', ...POS }).args.pointerId, protocol.POINTER_ID_GENERIC_FINGER);
  const two = toControl({ type: 'touch', action: 'move', pointerId: 1, ...POS });
  assert.equal(two.method, 'sendTouch');
  assert.equal(two.args.pointerId, 1n);
  assert.equal(two.args.action, protocol.MOTION_ACTION.MOVE);
  for (const bad of [{ pointerId: 10 }, { pointerId: -1 }, { pointerId: 'mouse' }, { action: 'hover' }, { screenWidth: 0 }, { x: 1.5 }]) {
    assert.equal(toControl({ type: 'touch', action: 'down', ...POS, ...bad }), null, JSON.stringify(bad));
  }
});

test('scroll, key, text, paste, rotate are checked; anything else is dropped', () => {
  assert.deepEqual(toControl({ type: 'scroll', ...POS, vscroll: -1, hscroll: 0 }).args, { ...POS, vscroll: -1, hscroll: 0 });
  assert.equal(toControl({ type: 'scroll', ...POS, vscroll: 99 }), null);
  assert.deepEqual(toControl({ type: 'key', action: 'down', keycode: 66, metastate: 0x1001 }).args, { action: 0, keycode: 66, metastate: 0x1001, repeat: 0 });
  assert.equal(toControl({ type: 'key', action: 'down', keycode: 9999 }), null);
  assert.equal(toControl({ type: 'text', text: 'á' }).method, 'sendText');
  assert.equal(toControl({ type: 'text', text: '' }), null);
  assert.deepEqual(toControl({ type: 'paste', text: 'hola' }), { method: 'sendClipboard', args: { text: 'hola', paste: true } });
  assert.equal(toControl({ type: 'rotate' }).method, 'sendRotate');
  for (const bad of [null, 'x', {}, { type: 'exec' }, { type: 'set_clipboard', text: 'x' }]) assert.equal(toControl(bad), null);
});

test('INJECT_SCROLL_EVENT: 21 bytes, scrcpy v5.0.1 layout, value/16 as int16 fixed point', () => {
  const b = protocol.encodeScrollEvent({ ...POS, hscroll: 0, vscroll: -1 });
  assert.equal(b.length, 21);
  assert.equal(b[0], protocol.CONTROL_MSG_TYPE.INJECT_SCROLL_EVENT);
  assert.equal(b.readInt32BE(1), 100);
  assert.equal(b.readInt32BE(5), 200);
  assert.equal(b.readUInt16BE(9), 720);
  assert.equal(b.readUInt16BE(11), 1280);
  assert.equal(b.readInt16BE(13), 0);
  assert.equal(b.readInt16BE(15), -2048); // -1/16 * 2^15
  assert.equal(protocol.encodeScrollEvent({ ...POS, vscroll: 16 }).readInt16BE(15), 0x7fff); // clamped, as sc_float_to_i16fp
  assert.equal(protocol.encodeScrollEvent({ ...POS, vscroll: -40 }).readInt16BE(15), -0x8000);
});

test('SET_CLIPBOARD: sequence, paste flag, length-prefixed UTF-8, capped', () => {
  const b = protocol.encodeSetClipboard({ text: 'ñandú' });
  assert.equal(b[0], protocol.CONTROL_MSG_TYPE.SET_CLIPBOARD);
  assert.equal(b.readBigUInt64BE(1), 0n);
  assert.equal(b[9], 1);
  const len = b.readUInt32BE(10);
  assert.equal(b.subarray(14).toString('utf-8'), 'ñandú');
  assert.equal(len, Buffer.byteLength('ñandú'));
  const big = protocol.encodeSetClipboard({ text: 'x'.repeat(protocol.CLIPBOARD_MAX_BYTES + 50) });
  assert.equal(big.readUInt32BE(10), protocol.CLIPBOARD_MAX_BYTES);
});

test('WebSocket: a message over 1 MiB closes the connection instead of being buffered', async () => {
  const req = { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', upgrade: 'websocket' } };
  const pair = await new Promise((resolve) => {
    let client;
    const srv = net.createServer((server) => resolve({ server, client, srv }));
    srv.listen(0, '127.0.0.1', () => { client = net.connect(srv.address().port, '127.0.0.1'); });
  });
  const ws = wsServer.acceptUpgrade(req, pair.server);
  ws.on('error', () => {});
  let got = false;
  ws.on('message', () => { got = true; });
  const closed = new Promise((r) => ws.on('close', r));
  // FIN + TEXT, masked, 64-bit length = 2 GiB -- only the header is sent
  const header = Buffer.alloc(14);
  header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(2n ** 31n, 2);
  pair.client.write(header);
  await closed;
  assert.equal(got, false);
  pair.client.destroy();
  pair.srv.close();
});
