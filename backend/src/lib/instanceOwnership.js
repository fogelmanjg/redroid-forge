'use strict';

// #69: an identity that is removed must not stay behind in the instances it owned or created.
//
// Before this, DELETE /api/auth/identities/:id removed the account but left its id in every
// instance's `ownerId` list and in `createdId`. The id could not log in any more, so it granted
// nothing -- but the owners editor showed an id that matched nobody, an instance created by it
// counted against nobody's quota, and an instance it was the only owner of was silently left
// reachable by admins alone.
//
// Now removing an identity also:
//   - takes its id out of every `ownerId`;
//   - hands an instance left with no owner at all to the `heir` (the admin who removes it), so it
//     never ends up owned by nobody;
//   - attributes the quota of the instances it created (`createdId`) to the heir as well. Admins
//     are exempt from quotas, which is already the documented "rescue" case of PUT /created-by.
// Ids orphaned before this fix are found by orphans() (the Doctor's "instance-owners" check) and
// cleaned the same way.

const store = require('./store');

const ownersOf = (inst) => (Array.isArray(inst.ownerId) ? inst.ownerId : (inst.ownerId ? [inst.ownerId] : []));

// Pure: what forgetting `ids` would change. `heirId` may be null ("none" auth mode, no user):
// then an instance left without owners keeps an empty list (only admins see it, as before) and
// `createdId` becomes null.
// -> [{ id, name, ownerId, createdId, wasOwner, leftWithoutOwner, wasCreator }]
function plan(instances, ids, heirId = null) {
  const gone = new Set(ids);
  const changes = [];
  for (const inst of instances) {
    const owners = ownersOf(inst);
    const kept = owners.filter((o) => !gone.has(o));
    const wasOwner = kept.length !== owners.length;
    const wasCreator = !!inst.createdId && gone.has(inst.createdId);
    if (!wasOwner && !wasCreator) continue;
    const leftWithoutOwner = wasOwner && kept.length === 0;
    changes.push({
      id: inst.id,
      name: inst.name,
      ownerId: leftWithoutOwner && heirId ? [heirId] : kept,
      createdId: wasCreator ? heirId : inst.createdId,
      wasOwner,
      leftWithoutOwner,
      wasCreator,
    });
  }
  return changes;
}

// Applies plan() to the stored instances. -> the changes, without the new values (what to tell
// the admin: which instances, and how each one was affected).
function forget(ids, heirId, { list = () => store.readAll(), write = (all) => store.writeAll(all) } = {}) {
  const all = list();
  const changes = plan(all, ids, heirId);
  if (changes.length) {
    const byId = new Map(changes.map((c) => [c.id, c]));
    for (const inst of all) {
      const c = byId.get(inst.id);
      if (c) { inst.ownerId = c.ownerId; inst.createdId = c.createdId; }
    }
    write(all);
  }
  return changes.map(({ ownerId, createdId, ...rest }) => rest);
}

// Ids that instances mention (as owner or creator) but that match no identity at all.
// `isKnown(id)` -> boolean. -> [{ id, instances: [name] }]
function orphans(instances, isKnown) {
  const found = new Map();
  const note = (id, name) => {
    if (!id || isKnown(id)) return;
    if (!found.has(id)) found.set(id, new Set());
    found.get(id).add(name);
  };
  for (const inst of instances) {
    for (const o of ownersOf(inst)) note(o, inst.name);
    note(inst.createdId, inst.name);
  }
  return [...found].map(([id, names]) => ({ id, instances: [...names] }));
}

// Whether `id` is an identity this install knows, in ANY auth mode: an account kept while its
// mode is off (e.g. local accounts while running oidc-only) is not an orphan, it comes back when
// the mode does.
function identityExists(id) {
  if (require('./userStore').findById(id)) return true;
  if (require('./roleAssignments').findByExternalId(id)) return true;
  return !!process.env.REDROID_FORGE_OIDC_BOOTSTRAP_ADMIN_ID && id === process.env.REDROID_FORGE_OIDC_BOOTSTRAP_ADMIN_ID;
}

module.exports = { plan, forget, orphans, identityExists };
