// #71 forgeHelper: the forge's client for the privileged helper socket.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const forgeHelper = require('../src/lib/forgeHelper');

// A fake socket: records what the client writes, lets the test push a reply or an error.
function fakeConn() {
  const conn = new EventEmitter();
  conn.written = [];
  conn.write = (d) => { conn.written.push(d); };
  conn.destroy = () => { conn.destroyed = true; };
  return conn;
}

test('request sends one JSON line and resolves on an ok reply', async () => {
  const conn = fakeConn();
  const p = forgeHelper.request({ op: 'ping' }, { connect: () => conn });
  conn.emit('connect');
  assert.equal(conn.written[0], '{"op":"ping"}\n');
  conn.emit('data', Buffer.from('{"ok":true,"version":1}\n'));
  const resp = await p;
  assert.deepEqual(resp, { ok: true, version: 1 });
  assert.equal(conn.destroyed, true); // connection is closed after the reply
});

test('request rejects when the helper refuses (ok:false)', async () => {
  const conn = fakeConn();
  const p = forgeHelper.request({ op: 'apply-limits' }, { connect: () => conn });
  conn.emit('connect');
  conn.emit('data', Buffer.from('{"ok":false,"error":"bad sandboxId"}\n'));
  await assert.rejects(p, /helper refused: bad sandboxId/);
});

test('request rejects with HELPER_UNAVAILABLE on a socket error', async () => {
  const conn = fakeConn();
  const p = forgeHelper.request({ op: 'ping' }, { connect: () => conn });
  conn.emit('error', Object.assign(new Error('no socket'), { code: 'ENOENT' }));
  await assert.rejects(p, (e) => e.code === 'HELPER_UNAVAILABLE');
});

test('applyLimits builds the apply-limits request with the limits flattened', async () => {
  const conn = fakeConn();
  const p = forgeHelper.applyLimits('deadbeef', { memoryMb: 2048, swapMb: 0, cpusetCpus: '0,8' }, { connect: () => conn });
  conn.emit('connect');
  assert.deepEqual(JSON.parse(conn.written[0]), {
    op: 'apply-limits', sandboxId: 'deadbeef', memoryMb: 2048, swapMb: 0, cpusetCpus: '0,8',
  });
  conn.emit('data', Buffer.from('{"ok":true,"applied":{}}\n'));
  await p;
});

test('instanceMemStats builds the instance-mem-stats request and returns the stats', async () => {
  const conn = fakeConn();
  const p = forgeHelper.instanceMemStats('redroid-x', { connect: () => conn });
  conn.emit('connect');
  assert.deepEqual(JSON.parse(conn.written[0]), { op: 'instance-mem-stats', container: 'redroid-x' });
  conn.emit('data', Buffer.from('{"ok":true,"stats":{"currentBytes":123,"fileBytes":9,"inactiveFileBytes":4,"swapCurrentBytes":0}}\n'));
  const resp = await p;
  assert.deepEqual(resp.stats, { currentBytes: 123, fileBytes: 9, inactiveFileBytes: 4, swapCurrentBytes: 0 });
});

test('instanceMemPressure builds the instance-mem-pressure request and returns the pressure', async () => {
  const conn = fakeConn();
  const p = forgeHelper.instanceMemPressure('redroid-x', { connect: () => conn });
  conn.emit('connect');
  assert.deepEqual(JSON.parse(conn.written[0]), { op: 'instance-mem-pressure', container: 'redroid-x' });
  conn.emit('data', Buffer.from('{"ok":true,"pressure":{"currentBytes":2,"limitBytes":4,"pressureSome10":3,"pressureFull10":1}}\n'));
  const resp = await p;
  assert.deepEqual(resp.pressure, { currentBytes: 2, limitBytes: 4, pressureSome10: 3, pressureFull10: 1 });
});

test('instanceAppMemory builds the instance-app-memory request and returns the raw gather', async () => {
  const conn = fakeConn();
  const p = forgeHelper.instanceAppMemory('redroid-x', { connect: () => conn });
  conn.emit('connect');
  assert.deepEqual(JSON.parse(conn.written[0]), { op: 'instance-app-memory', container: 'redroid-x' });
  conn.emit('data', Buffer.from('{"ok":true,"running":true,"processes":[{"pid":1,"uid":10050}],"packagesList":"com.x 10050\\n","memory":{"usedMb":5,"limitMb":10}}\n'));
  const resp = await p;
  assert.equal(resp.running, true);
  assert.deepEqual(resp.processes, [{ pid: 1, uid: 10050 }]);
  assert.deepEqual(resp.memory, { usedMb: 5, limitMb: 10 });
});

test('videoSessionScan builds the video-session-scan request and returns the servers', async () => {
  const conn = fakeConn();
  const p = forgeHelper.videoSessionScan({ connect: () => conn });
  conn.emit('connect');
  assert.deepEqual(JSON.parse(conn.written[0]), { op: 'video-session-scan' });
  conn.emit('data', Buffer.from('{"ok":true,"servers":[{"key":"9:7","pid":9,"containerId":"abc","startedMs":1,"scid":null}]}\n'));
  const resp = await p;
  assert.deepEqual(resp.servers, [{ key: '9:7', pid: 9, containerId: 'abc', startedMs: 1, scid: null }]);
});

test('loadApparmor sends the load-apparmor op', async () => {
  const conn = fakeConn();
  const p = forgeHelper.loadApparmor({ connect: () => conn });
  conn.emit('connect');
  assert.deepEqual(JSON.parse(conn.written[0]), { op: 'load-apparmor' });
  conn.emit('data', Buffer.from('{"ok":true,"loaded":["a","b"]}\n'));
  await p;
});
