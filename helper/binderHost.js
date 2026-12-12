'use strict';

// #71 piece 4 (mover 2) -- read the HOST's legacy binder device nodes for the forge's slot
// assignment. Before #71 the forge peeked at `/proc/1/root/dev/binder*` (needs pid:host), because
// the container's own devtmpfs copies of those nodes are independent (always 0600, unlike the
// host's). Now the helper, on the host, reports existence + world-accessibility. Bounded: it only
// ever stats `/dev/(binder|hwbinder|vndbinder)N` paths, nothing else. (binderfs hosts never hit this
// path -- /dev/binderfs is bind-mounted into the forge and read locally.)

const NODE_RE = /^\/dev\/(binder|hwbinder|vndbinder)\d*$/;

function binderError(message) { const e = new Error(message); e.code = 'BINDER_BAD_REQUEST'; return e; }

function createBinderHost({ fs } = {}) {
  const fsmod = fs || require('fs');
  function check({ paths } = {}) {
    const list = Array.isArray(paths) ? paths : [];
    const nodes = list.map((p) => {
      if (typeof p !== 'string' || !NODE_RE.test(p)) throw binderError(`not a binder device node: ${JSON.stringify(p)}`);
      try {
        const st = fsmod.statSync(p);
        return { path: p, exists: true, worldAccessible: (st.mode & 0o006) === 0o006 };
      } catch {
        // A node that does not exist counts as accessible (the caller reports "missing" on its own).
        return { path: p, exists: false, worldAccessible: true };
      }
    });
    return { nodes };
  }
  return { check };
}

module.exports = { createBinderHost, NODE_RE };
