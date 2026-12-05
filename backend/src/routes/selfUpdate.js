const express = require('express');
const permissions = require('../lib/permissions');
const selfUpdate = require('../lib/selfUpdate');

// #33: update, rebuild or recreate this forge from the UI (lib/selfUpdate.js). Admin only: it
// replaces the app for everyone, and runs a container with the Docker socket.
const router = express.Router();

router.use((req, res, next) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  return next();
});

router.get('/', async (req, res) => {
  try {
    res.json(await selfUpdate.overview());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/', async (req, res) => {
  const { action, tag, allowOlder } = req.body || {};
  try {
    const ctx = await selfUpdate.context();
    if (!ctx) return res.status(409).json({ error: 'This forge was not started with Docker Compose, so it cannot rebuild itself.' });
    const r = await selfUpdate.start(ctx, { action, tag, allowOlder: allowOlder === true });
    console.log(`[self-update] ${req.user && req.user.username ? req.user.username : 'admin'} started ${action}${tag ? ` to ${tag}` : ''}`);
    res.status(202).json(r);
  } catch (e) {
    res.status(e.httpStatus || 500).json({ error: e.message });
  }
});

module.exports = router;
