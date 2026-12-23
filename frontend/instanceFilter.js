// Which instances the Instances tab shows, and in what order (1.0.0-beta.9) -- pure logic, no DOM,
// so it can be tested from node (backend/test/instanceFilter.test.js) and used by app.js in the
// browser, same split as instanceState.js.
//
// The same filter applies to the three views (Full, Minimal, Viewers):
//   - state: 'all' | 'active' | 'stopped'. Active = running, restarting or paused (it is still
//     holding CPU/RAM); everything else counts as stopped.
//   - query: part of the name, case-insensitive.
//   - hideLocked: leaves out the locked instances.
// An instance in trouble (dead, container missing, an unknown state) or with a backup/restore in
// progress is "pinned": the state filter and hideLocked never hide it, so a crash or a running job
// cannot go unnoticed behind a filter. The name search does hide it -- typing a name is asking for
// that one.
//
// Order, in every view: active first, then the ones in trouble, then the rest (that `rank` is a
// safety pin from #81 -- a crash/wedge always surfaces first, whatever the chosen order); then,
// inside each group, the chosen sort:
//   - sort: 'name' (default) -- natural alphabetical ("inst-2" before "inst-10").
//   - sort: 'port'           -- by ADB port, ascending (name breaks ties / missing ports last).
// The "viewers" view groups the result by orientation (viewersLayout.bands) but keeps this order
// inside each band, so picking 'port' reorders the 2x3 grid too, which is the point of the toggle.
(function (root) {
  const ACTIVE = new Set(['running', 'restarting', 'paused']);
  const KNOWN_QUIET = new Set(['created', 'exited', 'removing']);
  const FILTERS = ['all', 'active', 'stopped'];
  const SORTS = ['name', 'port'];

  function group(status) {
    return ACTIVE.has(status) ? 'active' : 'stopped';
  }

  function isProblem(status) {
    return !ACTIVE.has(status) && !KNOWN_QUIET.has(status);
  }

  // #81: a wedged instance has container status 'running' (so isProblem(status) is false), but it is
  // very much in trouble -- it must be pinned/ranked as such so a wedge cannot hide behind a filter.
  function instanceInTrouble(inst) {
    return isProblem(inst.status) || !!(inst.health && (inst.health.status === 'wedged' || inst.health.status === 'app-runaway'));
  }

  function rank(inst) {
    if (instanceInTrouble(inst)) return 1; // trouble (dead, missing, OR wedged) groups together
    if (ACTIVE.has(inst.status)) return 0;
    return 2;
  }

  function byName(a, b) {
    return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });
  }

  // ADB port ascending; an instance without a port (never assigned one) sorts last, and the name
  // breaks exact ties so the order is still deterministic.
  function byPort(a, b) {
    const pa = Number(a.adbPort) || Infinity;
    const pb = Number(b.adbPort) || Infinity;
    return (pa - pb) || byName(a, b);
  }

  function comparator(sort) {
    return sort === 'port' ? byPort : byName;
  }

  // -> { visible: [...], counts: { all, active, stopped } }
  // `counts` follow the search and hideLocked but not the state filter, so each button says how
  // many it would show.
  function apply(instances, { filter = 'all', query = '', hideLocked = false, busyIds = new Set(), sort = 'name' } = {}) {
    const state = FILTERS.includes(filter) ? filter : 'all';
    const order = comparator(SORTS.includes(sort) ? sort : 'name');
    const q = String(query || '').trim().toLowerCase();
    const pinned = (inst) => instanceInTrouble(inst) || busyIds.has(inst.id);
    const base = (instances || []).filter((inst) => {
      if (q && !String(inst.name || '').toLowerCase().includes(q)) return false;
      if (hideLocked && inst.locked && !pinned(inst)) return false;
      return true;
    });
    const counts = { all: base.length, active: 0, stopped: 0 };
    for (const inst of base) counts[group(inst.status)]++;
    const visible = base
      .filter((inst) => state === 'all' || group(inst.status) === state || pinned(inst))
      .sort((a, b) => (rank(a) - rank(b)) || order(a, b));
    return { visible, counts };
  }

  const api = { apply, group, isProblem, instanceInTrouble, FILTERS, SORTS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.InstanceFilter = api;
}(typeof window !== 'undefined' ? window : globalThis));
