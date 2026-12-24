'use strict';

// GHSA-38p6 O-02: the proxy resolves symlinks in bind host sources and requires the REAL target to
// stay under an allowed bind prefix (a symlink under a forge-writable prefix must not escape).
// Devices are validated elsewhere (policy device prefixes) and not flagged here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bindSymlinkEscape } = require('../../helper/dockerProxy');

test('bindSymlinkEscape: symlink under an allowed prefix that targets /etc is refused; legit stays', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-symlink-'));
  const prefix = path.join(root, 'sandbox-assets');
  fs.mkdirSync(prefix, { recursive: true });
  // a legit real file under the prefix
  const legit = path.join(prefix, 'busybox');
  fs.writeFileSync(legit, 'x');
  // an evil symlink under the prefix pointing outside
  const evil = path.join(prefix, 'evil');
  fs.symlinkSync('/etc', evil);

  const prefixes = [prefix];
  // legit bind passes
  assert.equal(bindSymlinkEscape({ HostConfig: { Binds: [`${legit}:/.redroid-forge/busybox:ro`] } }, prefixes), null);
  // symlink escape refused
  assert.match(bindSymlinkEscape({ HostConfig: { Binds: [`${evil}:/h`] } }, prefixes), /symlink escape/);
  // Devices are NOT checked against bind prefixes (they use the policy's device prefixes, live under
  // /dev which the forge cannot write) -- a device path outside the bind prefixes must NOT be flagged
  assert.equal(bindSymlinkEscape({ HostConfig: { Devices: [{ PathOnHost: '/dev/loop-control' }] } }, prefixes), null);
  // a not-yet-existing source under the prefix (resolved via its ancestor) passes
  assert.equal(bindSymlinkEscape({ HostConfig: { Binds: [`${path.join(prefix, 'meminfo')}:/x`] } }, prefixes), null);
  // named volume (no leading /) is ignored
  assert.equal(bindSymlinkEscape({ HostConfig: { Binds: ['redroid-forge-data:/data'] } }, prefixes), null);

  fs.rmSync(root, { recursive: true, force: true });
});
