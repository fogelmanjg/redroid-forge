'use strict';

// Are the optional modules' files there, and are they the ones this release expects? The versions
// are pinned in one place, scripts/setup-modules.sh, which leaves the checksum of what it installed
// in the folder (.sha256). A folder without that mark is someone's own build: not judged.

const fs = require('fs');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', '..', '..', 'scripts', 'setup-modules.sh');
// name in the script -> modules that use it, and the script's option that installs it
const USES = {
  wifi: { modules: ['wifi-interno'], group: 'wifi' },
  codec2: { modules: ['hwenc', 'hwdec'], group: 'hwenc' },
  'gl-nvidia': { modules: ['gl-nvidia'], group: 'nvidia' },
  nvenc: { modules: ['nvenc'], group: 'nvidia' },
};

// -> [{ name, envVar, version, sha256 }]
function pinned(file = SCRIPT) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return [...text.matchAll(/^([a-z0-9-]+)\|([A-Z0-9_]+)\|([^|\s]+)\|[^|\s]+\|([0-9a-f]{64})$/gm)]
    .map(([, name, envVar, version, sha256]) => ({ name, envVar, version, sha256 }));
}

// -> [{ name, group, users, missing, text }]
function problems({ usersOf, env = process.env, rows = pinned() }) {
  const out = [];
  const nvidia = rows.some((r) => r.name === 'gl-nvidia' && env[r.envVar]);
  for (const r of rows) {
    const use = USES[r.name];
    if (!use) continue;
    const users = usersOf(...use.modules);
    const dir = env[r.envVar] || (r.name === 'codec2' && env.REDROID_HWENC_ARTIFACTS_DIR) || '';
    const group = r.name === 'codec2' && nvidia ? 'nvidia' : use.group;
    const by = users.length ? ` Used by: ${users.join(', ')}.` : '';
    if (!dir) {
      // wifi has a folder of its own under backend/data when the variable is empty.
      if (users.length && r.name !== 'wifi') out.push({ name: r.name, group, users, missing: true, text: `${r.name}: ${r.envVar} is not set in .env.${by}` });
      continue;
    }
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      out.push({ name: r.name, group, users, missing: true, text: `${r.name}: ${dir} does not exist.${by}` });
      continue;
    }
    let mark = null;
    try { mark = fs.readFileSync(path.join(dir, '.sha256'), 'utf8').trim(); } catch { /* own build */ }
    if (mark && mark !== r.sha256) {
      out.push({ name: r.name, group, users, missing: false, text: `${r.name}: ${dir} is not the version this release uses (${r.version}).${by}` });
    }
  }
  return out;
}

module.exports = { pinned, problems, SCRIPT };
