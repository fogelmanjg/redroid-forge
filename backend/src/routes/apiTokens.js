'use strict';

// /api/api-tokens (#58): manage API tokens (lib/apiTokens.js) and the legacy loopback trust that
// they replace (lib/loopbackTrust.js).
//
// Tokens are managed only from a real login session, never with a token: a leaked token cannot
// mint more tokens, list the others or turn the loopback trust back on.

const express = require('express');
const auth = require('../lib/auth');
const apiTokens = require('../lib/apiTokens');
const loopbackTrust = require('../lib/loopbackTrust');
const permissions = require('../lib/permissions');

const router = express.Router();
const MAX_DAYS = 3650;

function requireSessionAccount(req, res, next) {
  if (auth.AUTH_MODE === 'none') {
    return res.status(404).json({ error: 'REDROID_FORGE_AUTH is "none" -- there are no accounts, so no tokens' });
  }
  if (!req.user || !req.user.id) {
    return res.status(403).json({ error: 'Log in with your own account to manage API tokens' });
  }
  if (req.user.viaToken) {
    return res.status(403).json({ error: 'API tokens cannot be managed with an API token -- log in instead' });
  }
  next();
}

router.get('/', requireSessionAccount, (req, res) => {
  const admin = permissions.canManageSettings(req.user);
  const tokens = (admin ? apiTokens.list() : apiTokens.listForOwner(req.user.id))
    .map((t) => ({ ...t, mine: t.ownerId === req.user.id }))
    .sort((a, b) => b.createdAt - a.createdAt);
  res.json({
    tokens,
    loopbackTrust: admin ? { enabled: loopbackTrust.enabled(), source: loopbackTrust.source() } : null,
  });
});

router.post('/', requireSessionAccount, (req, res) => {
  const { name, readOnly = true, expiresInDays = null } = req.body || {};
  let expiresAt = null;
  if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== '') {
    const days = Number(expiresInDays);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
      return res.status(400).json({ error: `Expiry: a whole number of days between 1 and ${MAX_DAYS}, or none` });
    }
    expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
  }
  try {
    const { token, record } = apiTokens.create({
      ownerId: req.user.id, ownerUsername: req.user.username || null, name, readOnly: readOnly !== false, expiresAt,
    });
    console.log(`[api-tokens] ${req.user.username || req.user.id} created token "${record.name}" (${record.readOnly ? 'read-only' : 'read-write'})`);
    res.status(201).json({ token, record });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

router.delete('/:id', requireSessionAccount, (req, res) => {
  const tok = apiTokens.findById(req.params.id);
  if (!tok) return res.status(404).json({ error: 'No such token' });
  if (tok.ownerId !== req.user.id && !permissions.canManageSettings(req.user)) {
    return res.status(404).json({ error: 'No such token' });
  }
  apiTokens.revoke(tok.id);
  console.log(`[api-tokens] ${req.user.username || req.user.id} revoked token "${tok.name}" of ${tok.ownerUsername || tok.ownerId}`);
  res.status(204).end();
});

router.put('/loopback-trust', requireSessionAccount, (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  if (loopbackTrust.source() === 'env') {
    return res.status(409).json({ error: 'Set by REDROID_FORGE_TRUST_LOOPBACK in .env -- change it there and restart' });
  }
  const enabled = req.body && req.body.enabled === true;
  loopbackTrust.set(enabled);
  console.log(`[api-tokens] ${req.user.username || req.user.id} turned the legacy loopback trust ${enabled ? 'ON' : 'OFF'}`);
  res.json({ enabled: loopbackTrust.enabled(), source: loopbackTrust.source() });
});

module.exports = router;
