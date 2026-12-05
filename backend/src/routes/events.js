const path = require('path');
const fs = require('fs');
const express = require('express');
const appEvents = require('../lib/appEvents');
const crashLogs = require('../lib/crashLogs');
const permissions = require('../lib/permissions');
const store = require('../lib/store');

const router = express.Router();

// #49: crashes and unexpected closures of the instances this user can see (lib/appEvents.js), with the
// filters of the Events page: ?instance=<id>&types=crash,anr&app=<text>&since=<ms>&userOnly=1&inUseOnly=1
router.get('/', (req, res) => {
  const q = req.query || {};
  let instances = permissions.visibleInstances(req.user, store.readAll());
  if (q.instance) instances = instances.filter((i) => i.id === String(q.instance));
  const types = q.types ? String(q.types).split(',').filter((t) => appEvents.TYPES.includes(t)) : null;
  const since = Number(q.since);
  res.json({
    types: appEvents.TYPES,
    events: appEvents.list(instances, {
      types: types && types.length ? types : null,
      app: q.app ? String(q.app).slice(0, 200) : '',
      since: Number.isFinite(since) && since > 0 ? since : null,
      userOnly: q.userOnly === '1',
      inUseOnly: q.inUseOnly === '1',
      limit: 1000,
    }),
  });
});

function instanceFor(req, res) {
  const instance = store.get(req.params.instanceId);
  if (!instance || !permissions.can(req.user, 'view', instance)) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  return instance;
}

// The text Android saved for a crash, a native crash or an ANR.
router.get('/:instanceId/:eventId/text', (req, res) => {
  const instance = instanceFor(req, res);
  if (!instance) return;
  const f = appEvents.textFile(instance.id, req.params.eventId);
  if (!f) return res.status(404).json({ error: 'No saved text for this event' });
  res.download(f, `${instance.name}-${req.params.eventId}.txt`);
});

// The files kept when Android restarted (crashLogs.js): logcat.gz and tombstones.
router.get('/:instanceId/restart/:stamp/:file', (req, res) => {
  const instance = instanceFor(req, res);
  if (!instance) return;
  const { stamp, file } = req.params;
  if (!/^[0-9TZ-]+$/.test(stamp) || !/^[A-Za-z0-9._-]+$/.test(file)) return res.status(400).json({ error: 'Bad name' });
  const f = path.join(crashLogs.instanceDir(instance.id), stamp, file);
  if (!fs.existsSync(f)) return res.status(404).json({ error: 'Not found' });
  res.download(f, `${instance.name}-${stamp}-${file}`);
});

module.exports = router;
