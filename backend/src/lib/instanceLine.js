'use strict';

// redroid-forge 1.7.x handles privileged instances only; unprivileged ("walled") ones are 2.0.x. A forge
// is one or the other, never both. A 1.3-1.6 installation could have a mix, so this line recognises the
// unprivileged ones in its data and leaves them alone: starting one here would silently rebuild it as
// a privileged container. They stay listed so they can be backed up and moved (docs/MIGRATING.md).

const GUIDE = `https://github.com/fogelmanjg/redroid-forge/blob/v${require('../../package.json').version}/docs/MIGRATING.md`;

// The fields 1.3-1.6 and 2.0 store: the chosen mode, what the container really is, and the first
// format, a plain boolean.
function isUnsupported(instance = {}) {
  return instance.unprivilegedMode === 'unprivileged' || instance.unprivilegedActive === true || instance.unprivileged === true;
}

function assertSupported(instance) {
  if (!isUnsupported(instance)) return;
  throw Object.assign(new Error(
    `Instance "${instance.name}" is unprivileged, which redroid-forge 1.7 does not support. Its data is untouched: back it up and move it as explained in ${GUIDE}`,
  ), { httpStatus: 409 });
}

// What an unsupported instance still allows, besides reading: stopping it, backing it up, its lock and,
// once moved, deleting it.
const ALLOWED = new Set(['POST /stop', 'POST /backup', 'POST /lock', 'POST /unlock', 'DELETE /']);

// For router.use('/:id'): refuses everything else before it reaches its route.
function guard({ get }) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const instance = get(req.params.id);
    if (!instance || !isUnsupported(instance) || ALLOWED.has(`${req.method} ${req.path.replace(/(.)\/$/, '$1')}`)) return next();
    try { assertSupported(instance); } catch (e) { return res.status(e.httpStatus).json({ error: e.message }); }
    return next();
  };
}

module.exports = { isUnsupported, assertSupported, guard, GUIDE };
