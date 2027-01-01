'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { clientAddress, sameNetwork, knockSource } = require('../src/lib/clientAddress');

const PROXY = '100.64.0.10';
const PC = '100.64.0.20';
const HOST = '100.64.0.30';
const req = (remoteAddress, xff, localAddress) => ({ socket: { remoteAddress, localAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} });
const interfaces = { eth0: [{ address: '192.0.2.30', cidr: '192.0.2.30/24' }], tailscale0: [{ address: HOST, cidr: `${HOST}/32` }] };

test('a direct connection is the client itself', () => {
  assert.equal(clientAddress(req(`::ffff:${PC}`)).ip, PC);
});

test('from this host itself the client is unknown (a tunnel), unless a local proxy says it', () => {
  assert.equal(clientAddress(req('127.0.0.1')).ip, null);
  assert.equal(clientAddress(req('::ffff:127.0.0.1', PC)).ip, PC);
});

test('the header only counts from a declared proxy', () => {
  assert.deepEqual(clientAddress(req(PROXY, PC)), { ip: null, direct: false, proxy: PROXY });
  assert.equal(clientAddress(req(PROXY, PC), [PROXY]).ip, PC);
});

test('what the client wrote in the header itself is ignored', () => {
  assert.equal(clientAddress(req(PROXY, `9.9.9.9, ${PC}`), [PROXY]).ip, PC);
  assert.equal(clientAddress(req(PROXY, `${PC}, 127.0.0.1`), [PROXY]).ip, PC);
  assert.equal(clientAddress(req(PROXY, 'not-an-ip'), [PROXY]).ip, null);
});

test('the browser can be on the proxy machine itself', () => {
  assert.equal(clientAddress(req(PROXY, PROXY), [PROXY]).ip, PROXY);
});

test('an address of another network is not proposed', () => {
  assert.equal(sameNetwork(PC, HOST, interfaces), true);
  assert.equal(sameNetwork('192.0.2.20', '192.0.2.30', interfaces), true);
  assert.equal(sameNetwork('192.0.2.20', HOST, interfaces), false);
  assert.equal(sameNetwork('198.51.100.20', '192.0.2.30', interfaces), false);
  assert.equal(knockSource(req(PROXY, '192.0.2.20'), HOST, { trustedProxies: [PROXY], interfaces }).ip, null);
  assert.equal(knockSource(req(PROXY, PC), HOST, { trustedProxies: [PROXY], interfaces }).ip, PC);
  assert.deepEqual(knockSource(req(PROXY, PC), HOST, { interfaces }), { ip: null, undeclaredProxy: PROXY });
});

test('a direct connection to the same address is right even across a router', () => {
  assert.equal(knockSource(req('10.9.0.5', null, HOST), HOST, { interfaces }).ip, '10.9.0.5');
});
