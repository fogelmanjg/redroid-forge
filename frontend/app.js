const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const { t, loc } = I18n;

// Navigation (1.0.0-beta.12): three groups in the header, each with its own row of tabs below;
// Help has no group, it opens from the header menu. `currentTab` is the one on screen.
const TAB_GROUP = {
  instances: 'instances', events: 'instances', modules: 'modules', 'user-modules': 'modules', settings: 'config', 'scrcpy-local': 'config', doctor: 'config', identities: 'config',
};
const lastTabOfGroup = {};
let currentTab = 'instances';

// Highlights the current tab and its group and shows the right sub-tab row, loading nothing.
function syncNav() {
  const name = currentTab;
  const group = TAB_GROUP[name] || null;
  $$('.nav-group').forEach((b) => b.classList.toggle('active', b.dataset.group === group));
  // A group with a single tab needs no second row.
  $$('.subnav').forEach((n) => {
    n.hidden = n.dataset.group !== group || n.querySelectorAll('.tab-btn:not([hidden])').length < 2;
  });
  $$('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
}

function switchTab(name) {
  currentTab = name;
  if (TAB_GROUP[name]) lastTabOfGroup[TAB_GROUP[name]] = name;
  syncNav();
  if (name === 'instances') loadInstances();
  if (name === 'events') EventsPage.load();
  if (name === 'modules') loadModules();
  if (name === 'user-modules') loadUserModulesTab();
  if (name === 'doctor') loadDoctor();
  if (name === 'settings') loadSettings();
  if (name === 'identities') loadIdentities();
}

$$('.tab-btn').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
$$('.nav-group').forEach((btn) => btn.addEventListener('click', () => {
  const group = btn.dataset.group;
  const first = $(`.subnav[data-group="${group}"] .tab-btn:not([hidden])`);
  switchTab(lastTabOfGroup[group] || (first && first.dataset.tab));
}));

// #105: Settings sub-tabs -- one form, three panels. Just toggle which panel is visible; the single
// Save still submits every field (hidden inputs included), so switching tabs never drops an edit.
// Its own data-attribute/class (not .tab-btn/data-tab) so the top-level nav handler above ignores it.
$$('.settings-subnav button[data-settings-tab]').forEach((btn) => btn.addEventListener('click', () => {
  const tab = btn.dataset.settingsTab;
  $$('.settings-subnav button[data-settings-tab]').forEach((b) => b.classList.toggle('active', b === btn));
  $$('#settings-form .settings-tab-panel').forEach((p) => { p.hidden = p.dataset.settingsPanel !== tab; });
}));

async function api(path, opts) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) {
    // The session cookie expired or was never there (docs/ROADMAP.md Phase 7) -- the simplest
    // correct recovery is a reload, which re-runs AuthUi's own gate and shows the login dialog
    // again instead of this call's caller trying to render a now-stale, now-inaccessible UI.
    if (res.status === 401) { window.location.reload(); throw new Error('Session expired'); }
    const body = await res.json().catch(() => ({}));
    // status + modules (manifests pending acceptance, see moduleGate.js
    // in the backend) travel in the error so the caller can show the
    // contract modal without asking for it again.
    throw Object.assign(new Error(body.error || `HTTP ${res.status}`), {
      status: res.status,
      modules: body.modules,
    });
  }
  if (res.status === 204) return null;
  return res.json();
}

// The host clients use for ADB (Settings > ADB address for clients, 1.0.0-beta.7); the page's own
// host name when not set. Loaded once at startup (and after saving Settings) from
// GET /api/settings/client, which any logged-in account may read.
let clientSettings = { adbHost: null };
function adbHost() { return clientSettings.adbHost || location.hostname; }
async function loadClientSettings() {
  try { clientSettings = await api('/settings/client'); } catch (e) { /* keep the page host */ }
}


// Live "is this ADB port free?" check shared by the create dialog, the Configure panel and
// Settings' own range field -- all three talk to the same backend source of truth
// (portAllocator.js) through two thin endpoints (GET /instances/adb-port-check,
// GET /settings/adb-port-range-check), so this is wiring, not business logic. Debounced by a
// token (same "it was unticked while checking" race-guard shape as fileModuleOption further
// down, just generalized to "the input changed again before this reply came back") rather than
// a timer id, since a fast typist can fire several requests whose replies arrive out of order.
function wireLivePortCheck(input, warnEl, buildCheck) {
  let token = 0;
  let timer = null;
  const run = async () => {
    const mine = ++token;
    const result = await buildCheck(input.value).catch(() => null);
    if (mine !== token) return; // superseded by a later keystroke -- its own reply wins instead
    if (result) { warnEl.hidden = false; warnEl.textContent = result; } else { warnEl.hidden = true; warnEl.textContent = ''; }
  };
  input.addEventListener('input', () => {
    warnEl.hidden = true;
    clearTimeout(timer);
    timer = setTimeout(run, 400);
  });
  input.addEventListener('blur', () => { clearTimeout(timer); run(); });
}

// Matches the backend's own name rule (routes/instances.js, both at creation and at
// PUT /:id/name): lowercase letters, digits and hyphens, 1-40 chars, not starting with a
// hyphen. Rather than reject "cifi nuevo nuevo" outright, turn whitespace/underscores into
// hyphens and drop anything else not allowed -- the same one-time papercut otherwise hits both
// the create form and the rename field for the exact same rule.
function normalizeInstanceName(raw) {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 40);
}

// Copies text to the clipboard. navigator.clipboard only exists in a "secure context" (https or
// localhost): when the UI is opened by IP over plain http (e.g. through Tailscale) it is missing, so
// there is a fallback that uses a temporary textarea. Both have to be called from a user gesture.
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* falls through to the fallback */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function androidIdCellHtml(inst) {
  if (!inst.hasGapps) return '<span class="muted">-</span>';
  if (!inst.androidId) return `<span class="muted">${t('instances.waitingBoot')}</span>`;
  if (inst.androidIdRegisteredAt) {
    return `<code>${inst.androidId}</code><br><span class="ok-text">${t('instances.registered')}</span>`;
  }
  const hoursLeft = Math.round(48 - (Date.now() - new Date(inst.createdAt).getTime()) / 3_600_000);
  const urgent = hoursLeft <= 12;
  return `
    <code>${inst.androidId}</code>
    <br>
    <span class="${urgent ? 'fail-text' : 'warn-text'}">
      ${t('instances.unregistered')}${hoursLeft > 0 ? ` (~${hoursLeft}h)` : t('instances.expired')}
    </span>
  `;
}

// Applies (profileValue='redroid') or reverts a device profile; handles the Phase 4 contract
// gate the same way createInstance does (428 + pending manifests -> show the modal -> retry once).
async function applyDeviceProfile(instanceId, profileValue) {
  const body = { profile: profileValue === 'redroid' ? undefined : profileValue };
  try {
    await api(`/instances/${instanceId}/device-profile`, { method: 'POST', body: JSON.stringify(body) });
  } catch (err) {
    if (err.status === 428 && err.modules) {
      const allAccepted = await Contracts.ensureAccepted(err.modules);
      if (allAccepted) return applyDeviceProfile(instanceId, profileValue);
      return;
    }
    throw err;
  }
}

// Unlike device profile (which needs the overlay writable, so only while running), Docker's own
// Update API accepts Memory/CpusetCpus changes regardless of the container's state -- no
// running-only gate here. No module contract gate either: cpu/RAM limits are plain Docker
// resource limits (HostConfig.Memory/CpusetCpus), the same thing any container orchestrator
// does -- nothing third-party, nothing touching the host beyond what Docker itself already
// does for every container, nothing worth a "read and accept" step.
async function applyResources(instanceId, { memoryMb, swapMb, cpusetCpus, cpus }) {
  const body = {};
  if (memoryMb !== undefined) body.memoryMb = memoryMb;
  if (swapMb !== undefined) body.swapMb = swapMb;
  if (cpusetCpus !== undefined) body.cpusetCpus = cpusetCpus;
  if (cpus !== undefined) body.cpus = cpus;
  return api(`/instances/${instanceId}/resources`, { method: 'POST', body: JSON.stringify(body) });
}

// Host core count, for the per-core checkbox grid (see buildResourcesEditRow) -- fetched once
// at startup (loadHostCoreCount, called near the bottom of this file), not on every table
// refresh. Falls back to 16 (this host's real count) if Doctor could not be reached yet.
let hostCoreCount = null;
async function loadHostCoreCount() {
  try {
    const { cores } = await api('/doctor/cores');
    hostCoreCount = typeof cores === 'number' ? cores : null;
  } catch { hostCoreCount = null; }
}

// Installed version: free (no network call -- see versionCheck.js) and shown on every load.
// Whether a newer one exists on GitHub is NEVER checked on its own, only by this button, right
// now, on demand -- see backend/src/routes/version.js's own comment for why.
let installedVersion = null;
async function loadInstalledVersion() {
  try {
    const { installed, repoUrl } = await api('/version');
    installedVersion = installed;
    $('#app-version').textContent = `v${installed}`;
    // The installed version opens its own release notes; "GitHub" opens the project page.
    if (repoUrl) {
      $('#app-version').href = `${repoUrl}/releases/tag/v${encodeURIComponent(installed)}`;
      $('#app-version').title = t('version.releaseNotes');
      $('#app-repo-link').href = repoUrl;
    }
  } catch { $('#app-version').textContent = ''; }
}

async function checkForNewerVersion() {
  const btn = $('#btn-version-check');
  const label = $('#app-version');
  btn.disabled = true;
  const prevLabel = label.textContent;
  label.textContent = t('version.checking');
  try {
    const r = await api('/version/check', { method: 'POST' });
    label.textContent = r.newer
      ? t('version.newer', { latest: r.latest, installed: r.installed })
      : t('version.upToDate', { version: r.installed });
    if (r.newer && r.url) { label.title = r.url; label.href = r.url; }
  } catch (e) {
    label.textContent = t('version.error', { error: e.message });
    setTimeout(() => { if (label.textContent === t('version.error', { error: e.message })) label.textContent = prevLabel; }, 5000);
  } finally {
    btn.disabled = false;
  }
}
$('#btn-version-check').addEventListener('click', checkForNewerVersion);

// Instances redesign (24/10/2026): every per-instance editable thing used to be its own
// chip-click-to-toggle panel (openResourcesId/openDisplayId/openCodecId/openWifiInternoId).
// Now there are only two edit panels, opened by two dedicated buttons in the secondary line --
// grouped by what applying them actually costs, not by what they edit:
//   - openNoRestartId: CPU/RAM (Docker's live Update API, nothing interrupted).
//   - openRestartId: resolution/DPI/FPS/GPU mode, hwenc/hwdec, internal WiFi (all go through
//     the same POST /:id/display recreate) and device profile (a different route, but it also
//     restarts/interrupts whatever's running) -- one panel, several sub-sections.
// Storage/backups keeps its own existing toggle (openStorageId) -- it edits DATA, not instance
// options, so it was deliberately left out of this split.
let openNoRestartId = null;
let openRestartId = null;
let openOwnersId = null;
// Same purpose as the others above but for the inline name edit (pencil next to the name,
// buildInstanceRow below): without this, the background auto-poll's loadInstances({silent:true})
// rebuilds the row mid-edit and silently throws away whatever the user had just typed.
let openRenameId = null;
// {id, username} for every known account/identity -- fetched lazily the first time the Owners
// panel opens (see its toggle button below), same pattern as userModulesCache/
// networkInterfacesCache for the other edit panels.
let directoryCache = null;

// Live preview toggle state (Hito 2 of the web viewer work), per user via localStorage -- default
// off for every instance: nobody pays the cost of a real scrcpy-server session (real encode on
// the device, even at 5fps) just for having opened the dashboard, per the plan's own decided
// "native capability, opt-in behavior" split. Persisted so a reload keeps whatever the user
// explicitly turned on, same spirit as I18n's own `lang` localStorage key.
function loadPreviewIds() {
  // 'ventanitaIds' is the same setting's key before the 21/11/2026 rename (ventanita -> live
  // preview): read it as a fallback so nobody loses the previews they had turned on.
  try {
    return new Set(JSON.parse(localStorage.getItem('previewIds') || localStorage.getItem('ventanitaIds') || '[]'));
  } catch (e) { return new Set(); }
}
function savePreviewIds(ids) {
  try { localStorage.setItem('previewIds', JSON.stringify(Array.from(ids))); } catch (e) { /* no storage: just won't persist across reloads */ }
}
let previewIds = loadPreviewIds();

// Instances tab view mode (15/11/2026) -- "full" (today's row-pair table, unchanged), "minimal"
// (name+address+actions only, for someone who, in the user's own words, "no quiere saber nada de
// nada"), "viewers" (a grid of live previews, one per instance). Persisted per browser, same
// spirit as previewIds/I18n's own `lang` key -- a reload keeps whichever view this user picked,
// not necessarily what anyone else using this dashboard prefers.
function loadInstanceViewMode() {
  const v = localStorage.getItem('instanceViewMode');
  return (v === 'minimal' || v === 'viewers') ? v : 'full';
}
function saveInstanceViewMode(mode) {
  try { localStorage.setItem('instanceViewMode', mode); } catch (e) { /* no storage: just won't persist */ }
}
let instanceViewMode = loadInstanceViewMode();

// "Viewers" size (1.0.0-rc.2): every preview's LONG side, in px, the same for all whatever the
// instance's resolution (viewersLayout.js). It drives BOTH the size each preview is drawn at AND
// the backend capture size (Viewer.mountPreview/setSize), so a small capture is never stretched
// by CSS. Clamped to the slider's own range.
function loadViewersLongSide() {
  let v = NaN;
  try { v = parseInt(localStorage.getItem('viewersLongSide'), 10); } catch (e) { /* no storage */ }
  return (Number.isFinite(v) && v >= ViewersLayout.LONG_MIN && v <= ViewersLayout.LONG_MAX) ? v : 300;
}
let viewersLongSide = loadViewersLongSide();

// A <details class="dropdown">'s summary always shows its active item (1.0.0-beta.12), whatever set
// it -- a click, a saved preference, the filter counts changing -- so this watches the panel
// instead of every place that changes it. Picking an item closes the dropdown.
function wireDropdown(details) {
  const label = details.querySelector('.dropdown-label');
  const panel = details.querySelector('.dropdown-panel');
  const sync = () => {
    const active = panel.querySelector('.dropdown-item.active');
    label.innerHTML = active ? active.innerHTML : '';
  };
  new MutationObserver(sync).observe(panel, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
  panel.addEventListener('click', (e) => { if (e.target.closest('.dropdown-item')) details.open = false; });
  sync();
}
$$('details.dropdown').forEach(wireDropdown);

// `[data-view-mode]`, not `.view-mode-btn`: the state filter buttons (1.0.0-beta.9) share that
// class for their look, and must not be caught by this switch.
$$('[data-view-mode]').forEach((btn) => {
  btn.classList.toggle('active', btn.dataset.viewMode === instanceViewMode);
  btn.addEventListener('click', () => {
    if (btn.dataset.viewMode === instanceViewMode) return;
    instanceViewMode = btn.dataset.viewMode;
    saveInstanceViewMode(instanceViewMode);
    $$('[data-view-mode]').forEach((b) => b.classList.toggle('active', b === btn));
    loadInstances({ silent: true });
  });
});
// "Free" (the slider is the scale, each band wraps) or "fit" (each band in one row across the width).
let viewersFit = false;
try { viewersFit = localStorage.getItem('viewersFit') === '1'; } catch (e) { /* no storage */ }

// The last draw's running cards, in order: [{ id, w, h, card, viewerWrap }].
let viewerCardsDrawn = [];
function viewersLayoutNow() {
  return ViewersLayout.layout(viewerCardsDrawn, {
    mode: viewersFit ? 'fit' : 'free', longSide: viewersLongSide,
    gridWidth: $('#instances-grid').clientWidth,
    gap: 16, // .viewers-band-cards gap: 1rem
    pad: 24, // .instance-card padding 0.7rem on both sides + its 1px borders
  });
}
// Sizes every drawn preview and its capture, without rebuilding the cards (slider, window resize).
function resizeViewerCaptures() {
  const { sizes } = viewersLayoutNow();
  for (const vc of viewerCardsDrawn) {
    const s = sizes[vc.id];
    vc.card.style.setProperty('--pw', `${s.width}px`);
    vc.card.style.setProperty('--ph', `${s.height}px`);
    Viewer.setSize(vc.id, s.capture);
  }
}

const viewersScaleSlider = $('#viewers-size-slider');
viewersScaleSlider.value = viewersLongSide;
const viewersFitSelect = $('#viewers-columns');
viewersFitSelect.value = viewersFit ? 'fit' : 'free';
viewersScaleSlider.disabled = viewersFit;
viewersScaleSlider.addEventListener('input', () => {
  viewersLongSide = parseInt(viewersScaleSlider.value, 10);
  try { localStorage.setItem('viewersLongSide', String(viewersLongSide)); } catch (e) { /* no storage */ }
  // Live, while dragging -- every card's own session gets the new capture size right away.
  if (instanceViewMode === 'viewers') resizeViewerCaptures();
});
viewersFitSelect.addEventListener('change', () => {
  viewersFit = viewersFitSelect.value === 'fit';
  try { localStorage.setItem('viewersFit', viewersFit ? '1' : '0'); } catch (e) { /* no storage */ }
  viewersScaleSlider.disabled = viewersFit;
  if (instanceViewMode === 'viewers') resizeViewerCaptures();
});
// A preview whose app turned the screen (portrait <-> landscape) belongs to the other band now:
// redraw from the last list, debounced (several can turn at once).
let viewersShapeTimer = null;
Viewer.onShapeChange(() => {
  if (instanceViewMode !== 'viewers') return;
  clearTimeout(viewersShapeTimer);
  viewersShapeTimer = setTimeout(() => loadInstances({ silent: true, fromCache: true }), 300);
});

// In "fit" a window/panel resize changes the scale: debounced so dragging the window edge does
// not send a resize per pixel.
let viewersResizeTimer = null;
if (window.ResizeObserver) {
  new ResizeObserver(() => {
    if (!viewersFit || instanceViewMode !== 'viewers') return;
    clearTimeout(viewersResizeTimer);
    viewersResizeTimer = setTimeout(resizeViewerCaptures, 300);
  }).observe($('#instances-grid'));
}

// State filter, name search and "hide locked" (1.0.0-beta.9), the same for the three views --
// see instanceFilter.js for what each one shows and why some instances are always shown. The
// state filter and the checkbox are remembered per browser like the view mode; the search is not
// (an old search left in the box would look like missing instances after a reload).
// Changing any of them redraws from the last list fetched instead of asking the backend again.
let lastInstances = null;
function loadInstanceFilter() {
  let v = null;
  try { v = localStorage.getItem('instanceFilter'); } catch (e) { /* no storage */ }
  return InstanceFilter.FILTERS.includes(v) ? v : 'all';
}
let instanceFilter = loadInstanceFilter();
let hideLockedInstances = false;
try { hideLockedInstances = localStorage.getItem('instanceHideLocked') === '1'; } catch (e) { /* no storage */ }

const redrawInstances = () => loadInstances({ silent: true, fromCache: true });
$$('[data-instance-filter]').forEach((btn) => {
  btn.classList.toggle('active', btn.dataset.instanceFilter === instanceFilter);
  btn.addEventListener('click', () => {
    instanceFilter = btn.dataset.instanceFilter;
    try { localStorage.setItem('instanceFilter', instanceFilter); } catch (e) { /* no storage */ }
    $$('[data-instance-filter]').forEach((b) => b.classList.toggle('active', b === btn));
    redrawInstances();
  });
});
// Sort order inside each state group (name | port), remembered per browser like the view mode and
// state filter. It drives the Full/Minimal lists and, inside each orientation band, the Viewers grid
// (viewersLayout.bands keeps this order) -- so picking "port" reorders the 2x3 previews too.
function loadInstanceSort() {
  let v = null;
  try { v = localStorage.getItem('instanceSort'); } catch (e) { /* no storage */ }
  return InstanceFilter.SORTS.includes(v) ? v : 'name';
}
let instanceSort = loadInstanceSort();
$$('[data-instance-sort]').forEach((btn) => {
  btn.classList.toggle('active', btn.dataset.instanceSort === instanceSort);
  btn.addEventListener('click', () => {
    instanceSort = btn.dataset.instanceSort;
    try { localStorage.setItem('instanceSort', instanceSort); } catch (e) { /* no storage */ }
    $$('[data-instance-sort]').forEach((b) => b.classList.toggle('active', b === btn));
    redrawInstances();
  });
});
const hideLockedBox = $('#instances-hide-locked');
hideLockedBox.checked = hideLockedInstances;
hideLockedBox.addEventListener('change', () => {
  hideLockedInstances = hideLockedBox.checked;
  try { localStorage.setItem('instanceHideLocked', hideLockedInstances ? '1' : '0'); } catch (e) { /* no storage */ }
  redrawInstances();
});
$('#instances-search').addEventListener('input', redrawInstances);
$('#instances-filter-reset').addEventListener('click', () => {
  instanceFilter = 'all';
  try { localStorage.setItem('instanceFilter', 'all'); } catch (e) { /* no storage */ }
  $$('[data-instance-filter]').forEach((b) => b.classList.toggle('active', b.dataset.instanceFilter === 'all'));
  $('#instances-search').value = '';
  hideLockedInstances = false;
  hideLockedBox.checked = false;
  try { localStorage.setItem('instanceHideLocked', '0'); } catch (e) { /* no storage */ }
  redrawInstances();
});

async function loadDirectoryCache() {
  try {
    directoryCache = await api('/auth/directory');
  } catch {
    directoryCache = [];
  }
}

// "0,1,8,9" or "0-3" (Docker's own cpuset syntax, see instanceParams.js) -> Set of core
// numbers, for the checkbox grid and conflict detection below.
function parseCoreSet(str) {
  const set = new Set();
  if (!str) return set;
  for (const part of str.split(',')) {
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      for (let i = Number(range[1]); i <= Number(range[2]); i++) set.add(i);
    } else if (/^\d+$/.test(part)) {
      set.add(Number(part));
    }
  }
  return set;
}
function coreSetToCpuset(set) {
  return Array.from(set).sort((a, b) => a - b).join(',');
}

// Informational only now -- editing happens through the dedicated "Resources" button, which
// opens the shared no-restart panel (see openNoRestartId above). Two separate chips, same as
// before, just no click handler of their own any more.
// 1.0.0-rc.5: non-blocking note after a live CPU change took cores away; gone after the next start.
function buildRestartSuggestedChip(inst) {
  if (!inst.restartSuggested) return null;
  const chip = document.createElement('span');
  chip.className = 'resource-chip resource-chip-warn';
  chip.textContent = t('instances.resources.restartSuggested');
  chip.title = t('instances.resources.restartSuggestedHint');
  return chip;
}

// 1.0.0-rc.5: shown for a day after the app restarted the instance because its Android restarted on
// its own (backend lib/androidRestartWatch.js).
function buildAndroidRestartedChip(inst) {
  if (!inst.androidRestartedAt) return null;
  const at = new Date(inst.androidRestartedAt);
  if (Number.isNaN(at.getTime()) || Date.now() - at.getTime() > 24 * 3_600_000) return null;
  const chip = document.createElement('span');
  chip.className = 'resource-chip resource-chip-warn';
  chip.textContent = t('instances.androidRestarted', { when: at.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) });
  chip.title = t('instances.androidRestartedHint');
  return chip;
}

// #81: the instance health watchdog's verdict (backend lib/instanceHealthWatch.js). Wedged =
// container Up but Android dead (danger); a healthy instance with a hung host-side helper is the
// calmer warn. Nothing shown when clean.
function buildHealthChip(inst) {
  const h = inst.health;
  if (!h) return null;
  const chip = document.createElement('span');
  if (h.status === 'wedged') {
    chip.className = 'resource-chip resource-chip-danger';
    chip.textContent = t('instances.health.wedged');
    const reasons = h.reasons && h.reasons.length ? h.reasons.join('\n') : t('instances.health.wedgedHint');
    chip.title = `${reasons}\n\n${t('instances.health.levelLine', { level: t(`instances.health.level.${h.level || 'alert'}`) })}`;
    return chip;
  }
  // #83: Android is healthy but the app on top is burning CPU or looping on OOM. Danger, but a
  // different problem from a wedge (the remedy is to force-stop the app, not touch the instance).
  if (h.status === 'app-runaway') {
    chip.className = 'resource-chip resource-chip-danger';
    chip.textContent = t('instances.health.appRunaway');
    const reasons = h.reasons && h.reasons.length ? h.reasons.join('\n') : t('instances.health.appRunawayHint');
    chip.title = `${reasons}\n\n${t('instances.health.levelLine', { level: t(`instances.health.level.${h.level || 'alert'}`) })}`;
    return chip;
  }
  if (h.actions && h.actions.indexOf('kill-hung-helpers') !== -1) {
    chip.className = 'resource-chip resource-chip-warn';
    chip.textContent = t('instances.health.hungHelper');
    chip.title = t('instances.health.hungHelperHint');
    return chip;
  }
  return null;
}

// #81: the per-instance watchdog escalation level. alert (detect only) | semi (auto-reap helpers) |
// full (auto-recover). Only configurers see the control; the backend enforces it too.
function buildWatchdogLevelControl(inst) {
  if (!AuthUi.can('configure')) return null;
  const wrap = document.createElement('label');
  wrap.className = 'resource-chip';
  wrap.title = t('instances.health.levelHint');
  wrap.appendChild(document.createTextNode(`${t('instances.health.levelLabel')} `));
  const sel = document.createElement('select');
  for (const lv of ['alert', 'semi', 'full']) {
    const opt = document.createElement('option');
    opt.value = lv;
    opt.textContent = t(`instances.health.level.${lv}`);
    if ((inst.watchdogLevel || 'alert') === lv) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', async () => {
    sel.disabled = true;
    try {
      await api(`/instances/${encodeURIComponent(inst.id)}/watchdog-level`, { method: 'PUT', body: JSON.stringify({ level: sel.value }) });
      await loadInstances({ silent: true });
    } catch (e) { alert(e.message); sel.disabled = false; }
  });
  wrap.appendChild(sel);
  return wrap;
}

// #70 cartel: the root-equivalent warning. The backend only sends inst.securityNotice to an admin
// (privilegedNoticeFor in routes/instances.js), so operator/viewer never get this chip -- the
// "oscuridad" the policy asks for. Rendered straight from the notice, no role check needed here.
function buildPrivilegedChip(inst) {
  if (!inst.securityNotice || inst.securityNotice.code !== 'privileged-root-equivalent') return null;
  const chip = document.createElement('span');
  chip.className = 'resource-chip resource-chip-danger';
  chip.textContent = t('instances.privileged.chip');
  chip.title = inst.securityNotice.message || t('instances.privileged.hint');
  return chip;
}

function buildResourcesChips(inst) {
  const frag = document.createDocumentFragment();
  const mk = (text) => {
    const chip = document.createElement('span');
    chip.className = 'resource-chip';
    chip.textContent = text;
    return chip;
  };
  const cpuChip = mk(`cpu: ${inst.cpusetCpus || t('instances.resources.noLimit')}`);
  // #81: the CPU quota (how much), shown next to the cpuset (which cores).
  if (inst.cpus) { cpuChip.textContent += ` (${t('instances.resources.maxCores', { n: inst.cpus })})`; cpuChip.title = t('instances.resources.maxCoresHint'); }
  frag.appendChild(cpuChip);
  const ram = mk(`ram: ${inst.memoryMb ? `${inst.memoryMb}MB` : t('instances.resources.noLimit')}`);
  // #54: the memory added for video sessions, apart from the limit the user chose.
  if (inst.memoryMb && inst.videoMemoryMb) {
    ram.textContent += ` + ${inst.videoMemoryMb}MB ${t('instances.resources.video')}`;
    ram.title = t('instances.resources.videoHint', { mb: inst.videoMemoryMb });
  }
  // #39: swap beyond the limit, if the instance has any.
  if (inst.memoryMb && inst.swapMb) ram.textContent += ` + ${inst.swapMb}MB swap`;
  frag.appendChild(ram);
  return frag;
}

// The expandable panel a chip click opens, spanning the full table width -- same idea as
// jg-dashboard's "edit-row" (an inline panel in the table flow, not a modal). `allInstances`
// is only used to compute cpuset conflicts against the OTHER rows already loaded, nothing of
// its own is fetched here.
// Owners (who can see/use this instance -- a list since 25/10/2026, e.g. a household's shared
// TV instance) + createdId attribution (who the quota, backend's quotas.js, counts against) --
// docs/ROADMAP.md Phase 7. Pure metadata, no Docker/restart involved, so it is its own
// lightweight panel rather than grouped with Resources/Configure. `directory`: {id, username}
// pairs from GET /auth/directory, used to show real names instead of opaque ids.
function buildOwnersEditRow(inst, directory) {
  const tr = document.createElement('tr');
  tr.className = 'edit-row';
  const td = document.createElement('td');
  td.colSpan = 1;
  const panel = document.createElement('div');
  panel.className = 'resources-edit-panel';

  const byId = new Map((directory || []).map((d) => [d.id, d.username]));
  const nameOf = (id) => byId.get(id) || id;
  // An instance created with no account behind it could carry [null] (fixed in 1.0.0-rc.3): never
  // send that back, or every add/remove is rejected.
  const owners = (inst.ownerId || []).filter((id) => typeof id === 'string' && id);

  const ownersHeader = document.createElement('div');
  ownersHeader.className = 'resources-edit-header';
  ownersHeader.textContent = t('instances.owners.header');
  panel.appendChild(ownersHeader);

  const list = document.createElement('ul');
  list.className = 'doctor-list';
  for (const ownerId of owners) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = nameOf(ownerId);
    li.appendChild(span);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'secondary';
    rm.textContent = t('instances.owners.remove');
    rm.disabled = owners.length <= 1; // never allowed to leave the list empty
    rm.title = rm.disabled ? t('instances.owners.lastOwnerHint') : '';
    rm.addEventListener('click', async () => {
      try {
        await api(`/instances/${inst.id}/owners`, {
          method: 'PUT',
          body: JSON.stringify({ ownerIds: owners.filter((id) => id !== ownerId) }),
        });
        await loadInstances({ silent: true });
      } catch (e) {
        alert(e.message);
      }
    });
    li.appendChild(rm);
    list.appendChild(li);
  }
  if (owners.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = t('instances.owners.none');
    list.appendChild(li);
  }
  panel.appendChild(list);

  const addRow = document.createElement('div');
  const select = document.createElement('select');
  const blankOpt = document.createElement('option');
  blankOpt.value = '';
  blankOpt.textContent = t('instances.owners.addPlaceholder');
  select.appendChild(blankOpt);
  for (const d of directory || []) {
    if (owners.includes(d.id)) continue;
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = d.username;
    select.appendChild(opt);
  }
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'secondary';
  addBtn.textContent = t('instances.owners.add');
  addBtn.addEventListener('click', async () => {
    if (!select.value) return;
    try {
      await api(`/instances/${inst.id}/owners`, {
        method: 'PUT',
        body: JSON.stringify({ ownerIds: [...owners, select.value] }),
      });
      await loadInstances({ silent: true });
    } catch (e) {
      alert(e.message);
    }
  });
  addRow.appendChild(select);
  addRow.appendChild(addBtn);
  panel.appendChild(addRow);

  // createdId -- who the quota counts against (never who can see/use it, that is ownerId just
  // above). An operator can only claim it for THEMSELVES, and only because they already have
  // "transfer-ownership" on this instance (gated the same way the panel's own toggle button is);
  // admin can attribute it to anyone in the directory, including themselves (the "rescue" case
  // that exempts an instance from every quota from then on -- see quotas.js's own comment).
  const createdHeader = document.createElement('div');
  createdHeader.className = 'resources-edit-header';
  createdHeader.textContent = t('instances.owners.createdByHeader');
  panel.appendChild(createdHeader);
  const createdP = document.createElement('p');
  createdP.className = 'muted';
  createdP.textContent = t('instances.owners.createdByCurrent', { name: inst.createdId ? nameOf(inst.createdId) : t('instances.owners.nobody') });
  panel.appendChild(createdP);

  const me = AuthUi.currentUser();
  if (me && me.role === 'admin') {
    const adminSelect = document.createElement('select');
    for (const d of directory || []) {
      const opt = document.createElement('option');
      opt.value = d.id;
      opt.textContent = d.username;
      opt.selected = d.id === inst.createdId;
      adminSelect.appendChild(opt);
    }
    adminSelect.addEventListener('change', async () => {
      try {
        await api(`/instances/${inst.id}/created-by`, { method: 'PUT', body: JSON.stringify({ createdId: adminSelect.value }) });
        await loadInstances({ silent: true });
      } catch (e) {
        alert(e.message);
        adminSelect.value = inst.createdId || '';
      }
    });
    panel.appendChild(adminSelect);
  } else if (me && inst.createdId !== me.id && owners.includes(me.id)) {
    const claimBtn = document.createElement('button');
    claimBtn.type = 'button';
    claimBtn.className = 'secondary';
    claimBtn.textContent = t('instances.owners.claim');
    claimBtn.addEventListener('click', async () => {
      try {
        await api(`/instances/${inst.id}/created-by`, { method: 'PUT', body: JSON.stringify({ createdId: me.id }) });
        await loadInstances({ silent: true });
      } catch (e) {
        alert(e.message);
      }
    });
    panel.appendChild(claimBtn);
  }

  td.appendChild(panel);
  tr.appendChild(td);
  return tr;
}

function buildResourcesEditRow(inst, allInstances) {
  const tr = document.createElement('tr');
  tr.className = 'edit-row';
  const td = document.createElement('td');
  td.colSpan = 1;
  const panel = document.createElement('div');
  panel.className = 'resources-edit-panel';

  // --- CPU affinity: a checkbox per core, never free text a user has to get the syntax of
  // right by hand -- and a live warning if the selection overlaps a core another instance
  // already has, the same conflict check jg-dashboard's panel does.
  const cpuHeader = document.createElement('div');
  cpuHeader.className = 'resources-edit-header';
  cpuHeader.textContent = t('instances.resources.cpuHeader');
  panel.appendChild(cpuHeader);

  const selected = parseCoreSet(inst.cpusetCpus);
  const othersUsing = new Map(); // core number -> [instance names using it]
  for (const other of allInstances) {
    if (other.id === inst.id || !other.cpusetCpus) continue;
    for (const core of parseCoreSet(other.cpusetCpus)) {
      if (!othersUsing.has(core)) othersUsing.set(core, []);
      othersUsing.get(core).push(other.name);
    }
  }

  // SMT pairing: on this host's convention (confirmed by the user on a 5700G, but it's the
  // standard Linux x86 SMT enumeration in general, Intel included) logical core N and N+half
  // are two threads of the SAME physical core, sharing part of its circuitry -- core 0 shares
  // with 8, 1 with 9, and so on up to half-1 with hostCoreCount-1. Laid out flat (flex-wrap)
  // this pairing was invisible; placed on an explicit CSS grid with one column per physical
  // core and one row per thread, core N sits directly above N+half so the shared pair is
  // visually obvious instead of having to do the arithmetic by eye.
  const half = Math.ceil((hostCoreCount || 16) / 2);
  const grid = document.createElement('div');
  grid.className = 'resources-cpu-grid';
  grid.style.gridTemplateColumns = `repeat(${half}, auto)`;
  const warnBox = document.createElement('div');
  function renderWarnings() {
    warnBox.innerHTML = '';
    if (selected.size === 0) {
      const w = document.createElement('div');
      w.className = 'resources-warn resources-warn-error';
      w.textContent = t('instances.resources.pickAtLeastOne');
      warnBox.appendChild(w);
    }
    const coresByConflictingName = new Map();
    for (const core of selected) {
      for (const name of (othersUsing.get(core) || [])) {
        if (!coresByConflictingName.has(name)) coresByConflictingName.set(name, []);
        coresByConflictingName.get(name).push(core);
      }
    }
    for (const [name, cores] of coresByConflictingName) {
      const w = document.createElement('div');
      w.className = 'resources-warn resources-warn-error';
      w.textContent = t('instances.resources.conflict', { cores: cores.join(', '), name });
      warnBox.appendChild(w);
    }
    // 1.0.0-rc.5: taking away cores a running instance already had -> suggest a restart (never
    // required: apps keep thread pools sized for the cores they saw at launch).
    if (inst.status === 'running' && selected.size > 0) {
      const before = inst.cpusetCpus ? parseCoreSet(inst.cpusetCpus) : new Set(Array.from({ length: hostCoreCount || 16 }, (_, i) => i));
      const removed = [...before].filter((c) => !selected.has(c)).sort((a, b) => a - b);
      if (removed.length > 0) {
        const w = document.createElement('div');
        w.className = 'resources-warn';
        w.textContent = t('instances.resources.coresRemovedHint', { cores: removed.join(', ') });
        warnBox.appendChild(w);
      }
    }
  }
  for (let i = 0; i < (hostCoreCount || 16); i++) {
    const label = document.createElement('label');
    label.className = 'resources-core-check';
    label.style.gridColumn = String((i % half) + 1);
    label.style.gridRow = String(Math.floor(i / half) + 1);
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = selected.has(i);
    chk.addEventListener('change', () => {
      if (chk.checked) selected.add(i); else selected.delete(i);
      renderWarnings();
    });
    label.appendChild(chk);
    label.appendChild(document.createTextNode(String(i)));
    grid.appendChild(label);
  }
  panel.appendChild(grid);
  renderWarnings();
  panel.appendChild(warnBox);

  // --- RAM: unlike cpuset, raising it is always a plain Docker live update. Lowering a RUNNING
  // container's memory.max means the kernel has to reclaim pages the instance is already using
  // right now -- confirmed for real against jg-dashboard (user tested it directly): it also just
  // calls Docker's live update for a lower value, no separate recreate path despite its own UI
  // text -- and in practice it does not take effect while running (the call is wrapped in
  // try/catch there and the failure is only logged, never surfaced, which from the UI looks
  // exactly like "no me deja bajarla"). So here: raising while running goes straight through;
  // lowering while running is confirmed first, then done as stop -> apply -> start (both values
  // just become the next start()'s container creation, no live-update risk at all) -- never a
  // silent attempt the user can't tell failed.
  const ramHeader = document.createElement('div');
  ramHeader.className = 'resources-edit-header';
  ramHeader.textContent = t('instances.resources.ramHeader');
  panel.appendChild(ramHeader);

  const ramInput = document.createElement('input');
  ramInput.type = 'number';
  ramInput.min = '1024'; // starting point, not 256: redroid under 1 GB is not a realistic choice
  ramInput.max = '65536';
  ramInput.step = '256'; // matches jg-dashboard's rd-input-sm
  ramInput.placeholder = t('instances.resources.ramNoLimit');
  ramInput.value = inst.memoryMb || '';
  panel.appendChild(ramInput);
  panel.appendChild(document.createTextNode(' MB'));

  // #39: swap beyond the RAM limit (0 = none). Needs a RAM limit; applied live, up or down.
  const swapHeader = document.createElement('div');
  swapHeader.className = 'resources-edit-header';
  swapHeader.textContent = t('instances.resources.swapHeader');
  panel.appendChild(swapHeader);
  const swapInput = document.createElement('input');
  swapInput.type = 'number';
  swapInput.min = '0';
  swapInput.max = '65536';
  swapInput.step = '256';
  swapInput.placeholder = '0';
  swapInput.value = inst.swapMb || '';
  swapInput.title = t('new.swapHint');
  panel.appendChild(swapInput);
  panel.appendChild(document.createTextNode(' MB'));
  const swapHint = document.createElement('div');
  swapHint.className = 'resources-hint';
  swapHint.textContent = t('new.swapHint');
  panel.appendChild(swapHint);

  if (inst.status === 'running') {
    const ramHint = document.createElement('div');
    ramHint.className = 'resources-warn';
    ramHint.textContent = t('instances.resources.ramLowerHint');
    panel.appendChild(ramHint);
  }

  // #81: the CPU quota (how much CPU), separate from the cpuset above (which cores). Blank = no cap.
  const cpuQuotaHeader = document.createElement('div');
  cpuQuotaHeader.className = 'resources-edit-header';
  cpuQuotaHeader.textContent = t('instances.resources.cpuQuotaHeader');
  panel.appendChild(cpuQuotaHeader);
  const cpuQuotaInput = document.createElement('input');
  cpuQuotaInput.type = 'number';
  cpuQuotaInput.min = '0.1';
  cpuQuotaInput.max = '64';
  cpuQuotaInput.step = '0.1';
  cpuQuotaInput.placeholder = t('instances.resources.noLimit');
  cpuQuotaInput.value = inst.cpus || '';
  cpuQuotaInput.title = t('instances.resources.cpuQuotaHint');
  panel.appendChild(cpuQuotaInput);
  panel.appendChild(document.createTextNode(` ${t('instances.resources.coresUnit')}`));
  const cpuQuotaHint = document.createElement('div');
  cpuQuotaHint.className = 'resources-hint';
  cpuQuotaHint.textContent = t('instances.resources.cpuQuotaHint');
  panel.appendChild(cpuQuotaHint);

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'secondary';
  applyBtn.textContent = t('instances.resources.apply');
  applyBtn.addEventListener('click', async () => {
    if (selected.size === 0) return;
    const memoryMb = ramInput.value === '' ? undefined : Number(ramInput.value);
    const swapMb = swapInput.value === '' ? 0 : Number(swapInput.value);
    const cpus = cpuQuotaInput.value === '' ? undefined : Number(cpuQuotaInput.value);
    const lowering = memoryMb !== undefined && !!inst.memoryMb && memoryMb < inst.memoryMb;
    if (lowering && inst.status === 'running' && !confirm(t('instances.resources.ramLowerConfirm'))) return;
    applyBtn.disabled = true;
    try {
      if (lowering && inst.status === 'running') {
        await api(`/instances/${inst.id}/stop`, { method: 'POST' });
        await applyResources(inst.id, { cpusetCpus: coreSetToCpuset(selected), memoryMb, swapMb, cpus });
        await api(`/instances/${inst.id}/start`, { method: 'POST' });
      } else {
        const result = await applyResources(inst.id, { cpusetCpus: coreSetToCpuset(selected), memoryMb, swapMb, cpus });
        // 1.0.0-rc.5: the new CPUs normally reach Android on the spot. Only an instance booted
        // without the CPU fix needs a restart for Android to count them; the limit itself is
        // already in force either way, so declining just leaves the count for the next start.
        if (result && result.androidCpus === 'next-start' && confirm(t('instances.resources.cpuRestartConfirm'))) {
          await api(`/instances/${inst.id}/restart`, { method: 'POST' });
        }
      }
      openNoRestartId = null;
      await loadInstances({ silent: true });
    } catch (e) {
      alert(e.message);
      applyBtn.disabled = false;
    }
  });
  panel.appendChild(applyBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = t('common.cancel');
  cancelBtn.addEventListener('click', () => {
    openNoRestartId = null;
    loadInstances({ silent: true });
  });
  panel.appendChild(cancelBtn);

  td.appendChild(panel);
  tr.appendChild(td);
  return tr;
}

// width/height/dpi/fps/gpuMode/hwenc/hwdec/wifi-interno all go through the same POST
// /:id/display route (see routes/instances.js) -- there is no live-update path for any of
// them, changing one always means a real recreate (/data is preserved, the container itself
// is not). One payload, one 428 + pending-manifests -> modal -> retry gate, shared by the
// merged restart panel below (replaces the old separate applyDisplay/applyCodec, which only
// differed in which fields of the same body they set).
async function applyInstanceConfig(instanceId, payload) {
  try {
    await api(`/instances/${instanceId}/display`, { method: 'POST', body: JSON.stringify(payload) });
  } catch (err) {
    if (err.status === 428 && err.modules) {
      const allAccepted = await Contracts.ensureAccepted(err.modules);
      if (allAccepted) return applyInstanceConfig(instanceId, payload);
      return;
    }
    throw err;
  }
}

// Informational chips for the secondary line -- no click handlers of their own any more.
// Editing all three (plus device profile) happens through the single "Configure" button, which
// opens buildRestartEditRow below.
function buildDisplayChip(inst) {
  if (!inst.display) return null;
  const d = inst.display;
  const chip = document.createElement('span');
  chip.className = 'resource-chip';
  chip.textContent = `${d.width}×${d.height} · ${d.dpi} dpi · ${d.fps} fps${inst.gpuMode ? ` · gpu:${inst.gpuMode}` : ''}`;
  return chip;
}
function buildCodecChips(inst) {
  const frag = document.createDocumentFragment();
  const ids = inst.requiredModuleIds || [];
  const mk = (label, mechanism) => {
    const chip = document.createElement('span');
    chip.className = 'resource-chip';
    chip.textContent = `${label}: ${mechanism}`;
    return chip;
  };
  const encodeMechanism = ids.includes('nvenc') ? 'nvenc' : ids.includes('hwenc') ? 'hwenc' : 'soft';
  frag.appendChild(mk('encode', encodeMechanism));
  frag.appendChild(mk('decode', ids.includes('hwdec') ? 'hwdec' : 'soft'));
  return frag;
}
function buildWifiInternoChip(inst) {
  const ids = inst.requiredModuleIds || [];
  const activeVirt = ids.includes('wifi-interno-virtwifi');
  const active = ids.includes('wifi-interno') || activeVirt;
  const chip = document.createElement('span');
  chip.className = 'resource-chip';
  chip.textContent = t(activeVirt ? 'instances.wifiInterno.onVirt' : (active ? 'instances.wifiInterno.on' : 'instances.wifiInterno.off'));
  return chip;
}
function buildDeviceProfileChip(inst) {
  const current = inst.deviceProfile || 'redroid';
  const chip = document.createElement('span');
  chip.className = 'resource-chip';
  chip.textContent = `profile: ${current === 'redroid' ? t('instances.deviceProfile.default') : current}`;
  return chip;
}
function buildNetworkChip(inst) {
  const hosts = inst.bindHosts && inst.bindHosts.length ? inst.bindHosts : ['127.0.0.1'];
  const localOnly = hosts.every((h) => h === '127.0.0.1' || h === '::1');
  // #75: an interface reachable beyond localhost WITHOUT a knock is a strong (danger) signal shown
  // on the card too, not just in the config panel; one that requires a knock is the calmer "warn".
  const knock = new Set(inst.knockRequiredHosts || []);
  const nonLocal = hosts.filter((h) => h !== '127.0.0.1' && h !== '::1');
  const withoutKnock = nonLocal.filter((h) => !knock.has(h));
  const chip = document.createElement('span');
  if (localOnly) {
    chip.className = 'resource-chip';
    chip.title = t('instances.network.localOnlyHint');
  } else if (withoutKnock.length) {
    chip.className = 'resource-chip resource-chip-danger';
    chip.title = t('instances.network.exposedNoKnockHint');
  } else {
    chip.className = 'resource-chip resource-chip-warn';
    chip.title = t('instances.network.exposedHint');
  }
  chip.textContent = `net: ${hosts.join(', ')}`;
  return chip;
}

// The one panel for everything that interrupts the instance to apply (recreate: display/gpu
// mode/hwenc/hwdec/wifi-interno -- restart: device profile). Replaces the four previously
// separate chip-toggle panels (buildDisplayEditRow/buildCodecEditRow/buildWifiInternoEditRow/
// the device-profile select) with one panel, several sub-sections, opened by the single
// "Configure" button -- all sub-sections are visible at once, no further nested toggles.
function buildRestartEditRow(inst) {
  const tr = document.createElement('tr');
  tr.className = 'edit-row';
  const td = document.createElement('td');
  td.colSpan = 1;
  const panel = document.createElement('div');
  panel.className = 'resources-edit-panel';

  const recreateHeader = document.createElement('div');
  recreateHeader.className = 'resources-edit-header';
  recreateHeader.textContent = t('instances.configure.recreateHeader');
  panel.appendChild(recreateHeader);

  // --- Screen & GPU mode ---
  const screenHeader = document.createElement('div');
  screenHeader.className = 'resources-edit-header';
  screenHeader.textContent = t('instances.configure.screenHeader');
  panel.appendChild(screenHeader);

  const grid = document.createElement('div');
  grid.className = 'display-edit-grid';
  const d = inst.display || {};
  const fields = [
    ['width', t('new.width'), d.width, 240, 7680],
    ['height', t('new.height'), d.height, 240, 7680],
    ['dpi', t('new.dpi'), d.dpi, 72, 640],
    ['fps', t('new.fps'), d.fps, 1, 120],
  ];
  const inputs = {};
  for (const [key, label, value, min, max] of fields) {
    const wrap = document.createElement('label');
    wrap.className = 'display-edit-field';
    const span = document.createElement('span');
    span.textContent = label;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.value = value ?? '';
    inputs[key] = input;
    wrap.appendChild(span);
    wrap.appendChild(input);
    grid.appendChild(wrap);
  }
  panel.appendChild(grid);

  // --- ADB port: same family as width/height/etc above (Docker's PortBindings are immutable
  // once a container exists, so this also always means a recreate) -- but kept as its own
  // field, not folded into `fields`/`grid`, since it needs the live free/taken check the
  // display fields don't (wireLivePortCheck, shared with the create dialog and Settings).
  const adbPortWrap = document.createElement('label');
  adbPortWrap.className = 'display-edit-field';
  const adbPortSpan = document.createElement('span');
  adbPortSpan.textContent = t('instances.adbPort.label');
  const adbPortInput = document.createElement('input');
  adbPortInput.type = 'number';
  adbPortInput.min = '1';
  adbPortInput.max = '65535';
  adbPortInput.value = inst.adbPort ?? '';
  adbPortWrap.appendChild(adbPortSpan);
  adbPortWrap.appendChild(adbPortInput);
  panel.appendChild(adbPortWrap);
  const adbPortWarn = document.createElement('p');
  adbPortWarn.className = 'resources-warn-error';
  adbPortWarn.hidden = true;
  panel.appendChild(adbPortWarn);
  wireLivePortCheck(adbPortInput, adbPortWarn, async (value) => {
    const port = Number(value);
    if (!value || port === inst.adbPort) return null; // unchanged, or momentarily empty while editing
    const status = await api(`/instances/adb-port-check?port=${port}&excludeInstanceId=${inst.id}`);
    if (status.free) return null;
    return status.usedBy === 'host'
      ? t('instances.adbPort.inUseHost')
      : t('instances.adbPort.inUseInstance', { name: status.usedBy.slice('instance:'.length) });
  });

  const gpuWrap = document.createElement('label');
  gpuWrap.className = 'display-edit-field';
  const gpuSpan = document.createElement('span');
  gpuSpan.textContent = t('new.gpuMode');
  const gpuSelect = document.createElement('select');
  for (const [value, text] of [['host', t('new.gpuModeHost')], ['guest', t('new.gpuModeGuest')]]) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    if (value === inst.gpuMode) opt.selected = true;
    gpuSelect.appendChild(opt);
  }
  gpuWrap.appendChild(gpuSpan);
  gpuWrap.appendChild(gpuSelect);
  panel.appendChild(gpuWrap);
  const gpuModeNote = document.createElement('p');
  gpuModeNote.className = 'muted';
  gpuModeNote.textContent = t('new.gpuModeNote');
  panel.appendChild(gpuModeNote);

  // #85: lmkd kill cooldown -- boot-only (ro.*), so it belongs in this recreate panel, not the
  // live-resources one. Empty = sent as the backend default (2000ms).
  const killWrap = document.createElement('label');
  killWrap.className = 'display-edit-field';
  const killSpan = document.createElement('span');
  killSpan.textContent = t('new.killTimeoutMs');
  const killInput = document.createElement('input');
  killInput.type = 'number';
  killInput.min = '0';
  killInput.max = '10000';
  killInput.step = '100';
  killInput.value = inst.killTimeoutMs ?? 2000;
  killInput.title = t('new.killTimeoutHint');
  killWrap.appendChild(killSpan);
  killWrap.appendChild(killInput);
  panel.appendChild(killWrap);

  // #70 sandbox mode -- admin-only, and applied through its OWN button (PUT /:id/sandbox-mode),
  // NOT the panel's main Apply: that Apply recreates via POST /:id/display, which is not yet
  // sandbox-aware, so the mode change rides the cross-over-capable /restart instead. Persisting the
  // mode takes effect on the next (re)start; if the live container already differs, offer to restart
  // now (that restart goes through restartInstanceRuntime, which does the right recreate).
  if (AuthUi.isAdmin()) {
    const sbxWrap = document.createElement('label');
    sbxWrap.className = 'display-edit-field';
    const sbxSpan = document.createElement('span');
    sbxSpan.textContent = t('new.sandboxMode');
    const sbxSelect = document.createElement('select');
    const currentMode = inst.unprivilegedMode || 'default';
    for (const [v, k] of [['default', 'new.sandboxDefault'], ['unprivileged', 'new.sandboxUnprivileged'], ['privileged', 'new.sandboxPrivileged']]) {
      const opt = document.createElement('option');
      opt.value = v; opt.textContent = t(k);
      if (v === currentMode) opt.selected = true;
      sbxSelect.appendChild(opt);
    }
    sbxWrap.append(sbxSpan, sbxSelect);
    panel.appendChild(sbxWrap);
    const sbxNote = document.createElement('p');
    sbxNote.className = 'muted';
    sbxNote.textContent = t('new.sandboxNote');
    panel.appendChild(sbxNote);
    const sbxStatus = document.createElement('p');
    sbxStatus.className = 'muted';
    sbxStatus.hidden = true;
    const sbxBtn = document.createElement('button');
    sbxBtn.type = 'button';
    sbxBtn.textContent = t('config.sandbox.apply');
    sbxBtn.disabled = true;
    sbxSelect.addEventListener('change', () => {
      sbxBtn.disabled = sbxSelect.value === currentMode;
      sbxStatus.hidden = true;
    });
    sbxBtn.addEventListener('click', async () => {
      sbxBtn.disabled = true;
      try {
        const r = await api(`/instances/${inst.id}/sandbox-mode`, { method: 'PUT', body: JSON.stringify({ unprivileged: sbxSelect.value }) });
        if (r.restartNeededToApply) {
          if (confirm(t('config.sandbox.restartConfirm'))) {
            await api(`/instances/${inst.id}/restart`, { method: 'POST' });
            openRestartId = null;
            await loadInstances({ silent: true });
            return;
          }
          sbxStatus.hidden = false;
          sbxStatus.textContent = t('config.sandbox.appliesNextStart');
        } else {
          await loadInstances({ silent: true });
          return;
        }
      } catch (e) {
        alert(e.message);
        sbxBtn.disabled = false;
      }
    });
    panel.append(sbxBtn, sbxStatus);
  }

  const ids = inst.requiredModuleIds || [];
  const checks = {};

  // venus3d: real 3D acceleration, part of what gpuMode=host means on this GPU rather than a
  // separate capability -- placed right under the gpuMode select for that reason, above encode.
  // Stays opt-in (never forced/auto-checked, same "explicit informed choice" reasoning as
  // hwdec/hwenc below) -- NOT blocked when unticked on host either, since deliberately
  // reproducing/diagnosing the broken path is a legitimate reason to pick that combination on
  // purpose. On an NVIDIA host specifically, plain gpuMode=host without it is a known-broken
  // combination (stock GBM/Mesa gralloc crash-loops SurfaceFlinger, see the module's own
  // README), so it gets a loud red warning instead of silence. Disabled-but-visible in guest
  // mode (not hidden) -- same convention as every other gpuMode-gated option here, so its own
  // state doesn't silently vanish out of the panel.
  const venus3dWrap = document.createElement('label');
  venus3dWrap.className = 'display-edit-field';
  venus3dWrap.style.flexDirection = 'row';
  const venus3dChk = document.createElement('input');
  venus3dChk.type = 'checkbox';
  venus3dChk.checked = ids.includes('venus3d');
  checks.venus3d = venus3dChk;
  venus3dWrap.appendChild(venus3dChk);
  venus3dWrap.appendChild(document.createTextNode(t('new.venus3d')));
  panel.appendChild(venus3dWrap);
  const venus3dStatus = document.createElement('p');
  venus3dStatus.hidden = true;
  panel.appendChild(venus3dStatus);

  function refreshVenus3dStatus() {
    if (gpuSelect.value !== 'host') {
      venus3dStatus.hidden = false;
      venus3dStatus.className = 'resources-warn';
      venus3dStatus.textContent = t('new.venus3dNeedsHost');
      return;
    }
    if (checks.venus3d.checked) { venus3dStatus.hidden = true; return; }
    api(`/modules/venus3d?imageId=${encodeURIComponent(inst.imageId)}`).then((m) => {
      venus3dStatus.hidden = !(gpuSelect.value === 'host' && !checks.venus3d.checked && m.hostCompatible);
      venus3dStatus.className = 'resources-warn resources-warn-error';
      venus3dStatus.textContent = t('new.venus3dRecommendedWarn');
    }).catch(() => { venus3dStatus.hidden = true; });
  }
  checks.venus3d.addEventListener('change', refreshVenus3dStatus);

  // --- Hardware encode/decode ---
  const codecHeader = document.createElement('div');
  codecHeader.className = 'resources-edit-header';
  codecHeader.textContent = t('instances.configure.codecHeader');
  panel.appendChild(codecHeader);

  // Encode: same mutually-exclusive-by-vendor select as the new-instance dialog (see
  // updateEncodeSelect) -- this instance's own imageId/hwEncCapable are already on `inst`
  // (set at creation, routes/instances.js), no catalog lookup needed.
  const encodeWrap = document.createElement('label');
  encodeWrap.className = 'display-edit-field';
  const encodeSpan = document.createElement('span');
  encodeSpan.textContent = t('new.encodeLabel');
  const encodeSelect = document.createElement('select');
  for (const [value, textKey] of [['', 'new.encodeNone'], ['hwenc', 'new.encodeHwenc'], ['nvenc', 'new.nvenc']]) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = t(textKey);
    encodeSelect.appendChild(opt);
  }
  const optHwenc = encodeSelect.options[1];
  const optNvenc = encodeSelect.options[2];
  encodeSelect.value = ids.includes('nvenc') ? 'nvenc' : ids.includes('hwenc') ? 'hwenc' : '';
  encodeWrap.appendChild(encodeSpan);
  encodeWrap.appendChild(encodeSelect);
  panel.appendChild(encodeWrap);
  const encodeStatus = document.createElement('p');
  encodeStatus.className = 'muted';
  encodeStatus.hidden = true;
  panel.appendChild(encodeStatus);

  // nvenc + venus3d together is a known-broken combination (01/11/2026 -- crashed the Android
  // guest's own system_server under load, root cause not yet found) -- see the matching comment
  // in the new-instance dialog's refreshNvencVenus3dWarn for the full reasoning. Not blocked,
  // just flagged.
  const nvencVenus3dWarn = document.createElement('p');
  nvencVenus3dWarn.className = 'resources-warn resources-warn-error';
  nvencVenus3dWarn.textContent = t('new.nvencVenus3dWarn');
  nvencVenus3dWarn.hidden = true;
  panel.appendChild(nvencVenus3dWarn);
  function refreshNvencVenus3dWarn() {
    nvencVenus3dWarn.hidden = !(encodeSelect.value === 'nvenc' && checks.venus3d.checked);
  }
  encodeSelect.addEventListener('change', refreshNvencVenus3dWarn);
  checks.venus3d.addEventListener('change', refreshNvencVenus3dWarn);

  // Decode (hwdec): no vendor split -- the same module id works on AMD/Intel (VA-API) and
  // NVIDIA (NVDEC), both only via gpuMode=host.
  const codecWarn = document.createElement('div');
  codecWarn.className = 'resources-warn';
  codecWarn.textContent = t('instances.codec.needsHost');
  panel.appendChild(codecWarn);
  const hwdecWrap = document.createElement('label');
  hwdecWrap.className = 'display-edit-field';
  hwdecWrap.style.flexDirection = 'row';
  const hwdecChk = document.createElement('input');
  hwdecChk.type = 'checkbox';
  hwdecChk.checked = ids.includes('hwdec');
  checks.hwdec = hwdecChk;
  hwdecWrap.appendChild(hwdecChk);
  hwdecWrap.appendChild(document.createTextNode(t('new.hwdec')));
  panel.appendChild(hwdecWrap);

  // Mirrors the "new instance" form: a module requiring a specific gpuMode must not stay
  // checkable/selectable once the select is switched away from it, instead of only warning
  // and letting the apply fail server-side with a 409 from moduleGate.check.
  function refreshCodecAvailability() {
    const needsHost = gpuSelect.value !== 'host';
    codecWarn.hidden = !needsHost;
    checks.hwdec.disabled = needsHost;
    if (needsHost) checks.hwdec.checked = false;
    checks.venus3d.disabled = needsHost;
    if (needsHost) checks.venus3d.checked = false;
    refreshVenus3dStatus();
    updateEncodeSelect({
      select: encodeSelect, optHwenc, optNvenc, status: encodeStatus,
      imageId: inst.imageId, hwEncCapable: inst.hwEncCapable, gpuMode: gpuSelect.value,
    }).then(refreshNvencVenus3dWarn);
  }
  gpuSelect.addEventListener('change', refreshCodecAvailability);
  refreshCodecAvailability();

  // --- Internal WiFi ---
  const wifiHeader = document.createElement('div');
  wifiHeader.className = 'resources-edit-header';
  wifiHeader.textContent = t('instances.configure.wifiHeader');
  panel.appendChild(wifiHeader);

  const wifiWrap = document.createElement('label');
  wifiWrap.className = 'display-edit-field';
  wifiWrap.style.flexDirection = 'row';
  const wifiChk = document.createElement('input');
  wifiChk.type = 'checkbox';
  wifiChk.checked = ids.includes('wifi-interno');
  wifiWrap.appendChild(wifiChk);
  wifiWrap.appendChild(document.createTextNode(t('instances.wifiInterno.label')));
  panel.appendChild(wifiWrap);

  // --- Network: which host interfaces this instance's ADB port binds to (docs/ROADMAP.md
  // Phase 6). Multi-select for any combination of specific addresses (e.g. localhost and a
  // Tailscale IP together) -- except "All interfaces (0.0.0.0)", which is not additive with
  // anything else: confirmed live that Docker either rejects binding 0.0.0.0 and a specific
  // address on the same port at once, or worse, silently publishes no port at all. Checking it
  // disables (and the backend independently collapses) every other option, so the UI never
  // promises a combination that cannot actually work. `redroid` itself has no access control,
  // so anything beyond localhost gets a visible warning that updates live, never a hard block.
  const netHeader = document.createElement('div');
  netHeader.className = 'resources-edit-header';
  netHeader.textContent = t('instances.configure.networkHeader');
  panel.appendChild(netHeader);

  const currentBindHosts = inst.bindHosts && inst.bindHosts.length ? inst.bindHosts : ['127.0.0.1'];
  const netOptions = [{ address: '127.0.0.1', label: t('instances.network.localhost') }];
  for (const i of (networkInterfacesCache || [])) {
    if (i.address === '127.0.0.1' || i.internal) continue;
    netOptions.push({ address: i.address, label: `${i.iface} (${i.address})` });
  }
  netOptions.push({ address: '0.0.0.0', label: t('instances.network.allInterfaces') });

  const netChecks = [];
  for (const opt of netOptions) {
    const wrap = document.createElement('label');
    wrap.className = 'display-edit-field';
    wrap.style.flexDirection = 'row';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = currentBindHosts.includes(opt.address);
    netChecks.push({ address: opt.address, chk });
    wrap.appendChild(chk);
    wrap.appendChild(document.createTextNode(opt.label));
    panel.appendChild(wrap);
  }
  const allIfacesCheck = netChecks.find(({ address }) => address === '0.0.0.0');
  const updateNetExclusivity = () => {
    const allChecked = allIfacesCheck.chk.checked;
    for (const { address, chk } of netChecks) {
      if (address === '0.0.0.0') continue;
      chk.disabled = allChecked;
      if (allChecked) chk.checked = false;
    }
  };
  allIfacesCheck.chk.addEventListener('change', updateNetExclusivity);
  updateNetExclusivity();

  // #75: the exposure warning differentiates knock vs no-knock; its logic is wired after the knock
  // checkboxes below exist. Created + appended here so it stays right under the interface list.
  const netWarn = document.createElement('div');
  panel.appendChild(netWarn);
  let updateNetWarn = () => {};

  // --- Port-knocking (docs/ROADMAP.md Phase 9): per bound interface (localhost/wildcard
  // excluded -- see instanceParams.parseKnockRequiredHosts for why), whether the ADB port
  // requires a knock before it answers at all. Applied together with everything else below
  // (single "Apply" button) even though, unlike bindHosts, this alone never needs a container
  // recreate (lib/fwknop.js) -- two "Apply"/"Guardar" buttons on the same panel was the exact
  // confusion already fixed once for device profile; no reason to leave a second one here.
  const knockHeader = document.createElement('div');
  knockHeader.className = 'resources-edit-header';
  knockHeader.textContent = t('instances.knock.header');
  panel.appendChild(knockHeader);

  const currentKnockHosts = new Set(inst.knockRequiredHosts || []);
  const knockChecks = [];
  for (const host of currentBindHosts) {
    if (['127.0.0.1', '::1', '0.0.0.0', '::'].includes(host)) continue;
    const wrap = document.createElement('label');
    wrap.className = 'display-edit-field';
    wrap.style.flexDirection = 'row';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = currentKnockHosts.has(host);
    knockChecks.push({ address: host, chk });
    wrap.appendChild(chk);
    wrap.appendChild(document.createTextNode(t('instances.knock.requireLabel', { address: host })));
    panel.appendChild(wrap);
  }

  // #75: a non-localhost interface with NO knock is a strong, un-silenceable warning (while
  // instances are privileged, ADB there is root on the host); one that requires a knock gets a calm
  // note instead. Reflects the live checkbox state (interfaces + knock), not just what is saved.
  updateNetWarn = () => {
    const checkedNonLocal = netChecks.filter(({ address, chk }) => chk.checked && address !== '127.0.0.1' && address !== '::1');
    if (checkedNonLocal.length === 0) { netWarn.style.display = 'none'; return; }
    const knockOn = new Set(knockChecks.filter(({ chk }) => chk.checked).map(({ address }) => address));
    const unprotected = checkedNonLocal.filter(({ address }) => !knockOn.has(address)).map(({ address }) => address);
    netWarn.style.display = '';
    if (unprotected.length) {
      netWarn.className = 'resources-warn resources-warn-error';
      netWarn.textContent = t('instances.network.warnExposedNoKnock', { addrs: unprotected.join(', ') });
    } else {
      netWarn.className = 'resources-warn';
      netWarn.textContent = t('instances.network.noteExposedKnock');
    }
  };
  for (const { chk } of netChecks) chk.addEventListener('change', updateNetWarn);
  for (const { chk } of knockChecks) chk.addEventListener('change', updateNetWarn);
  updateNetWarn();

  // Opening access itself is a routine, frequent action (every time someone wants to
  // connect), not a configuration change -- it lives in its own top-level row
  // (buildAdbAccessEditRow, next to the "Storage" button) instead of here. This panel only
  // ever decides WHICH interfaces are gated at all, which is the rare, admin-y part -- saved
  // by the single "Apply" button further down, not its own button.

  // --- Optional modules: gapps/arm-translation (hardcoded, same as the create form) plus
  // whatever stage-7 "user modules" the catalog has (CIFI today, see loadUserModulesCache) --
  // full parity with what the create form already lets you choose, just reachable after the
  // fact too. wifi-interno-virtwifi (EXPERIMENTAL) has no checkbox here either, same as
  // creation -- preserved automatically below instead of silently dropped.
  const modulesHeader = document.createElement('div');
  modulesHeader.className = 'resources-edit-header';
  modulesHeader.textContent = t('instances.configure.modulesHeader');
  panel.appendChild(modulesHeader);

  const gappsWrap = document.createElement('label');
  gappsWrap.className = 'display-edit-field';
  gappsWrap.style.flexDirection = 'row';
  const gappsChk = document.createElement('input');
  gappsChk.type = 'checkbox';
  gappsChk.checked = ids.includes('gapps');
  gappsWrap.appendChild(gappsChk);
  gappsWrap.appendChild(document.createTextNode(t('new.gapps')));
  panel.appendChild(gappsWrap);

  const armWrap = document.createElement('label');
  armWrap.className = 'display-edit-field';
  armWrap.style.flexDirection = 'row';
  const armChk = document.createElement('input');
  armChk.type = 'checkbox';
  armChk.checked = ids.includes('arm-translation');
  armWrap.appendChild(armChk);
  armWrap.appendChild(document.createTextNode(t('new.arm')));
  panel.appendChild(armWrap);

  const auroraWrap = document.createElement('label');
  auroraWrap.className = 'display-edit-field';
  auroraWrap.style.flexDirection = 'row';
  const auroraChk = document.createElement('input');
  auroraChk.type = 'checkbox';
  auroraChk.checked = ids.includes('aurora-store');
  auroraWrap.appendChild(auroraChk);
  auroraWrap.appendChild(document.createTextNode(t('new.auroraStore')));
  panel.appendChild(auroraWrap);

  const userModuleChecks = [];
  for (const m of (userModulesCache || [])) {
    const wrap = document.createElement('label');
    wrap.className = 'display-edit-field';
    wrap.style.flexDirection = 'row';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = ids.includes(m.id);
    userModuleChecks.push({ id: m.id, chk });
    wrap.appendChild(chk);
    wrap.appendChild(document.createTextNode(loc(m, 'nombre')));
    panel.appendChild(wrap);
  }

  // --- Device profile: a different backend route (restarts the container instead of
  // recreating it) than the resources/modules/network payload below, but both now apply from
  // the single button further down -- having two separate "Apply" buttons on the same panel
  // (one general, one device-profile-only) was confusing and gave no indication of which one
  // covered what. Only called when actually changed, so picking "no change" never forces an
  // extra restart on top of whatever the main payload already triggers.
  const profileHeader = document.createElement('div');
  profileHeader.className = 'resources-edit-header';
  profileHeader.textContent = t('instances.deviceProfile.header');
  panel.appendChild(profileHeader);

  const current = inst.deviceProfile || 'redroid';
  const profileSelect = document.createElement('select');
  for (const [value, text] of [['redroid', t('instances.deviceProfile.default')], ['samsung', 'Samsung Galaxy A55']]) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    if (value === current) opt.selected = true;
    profileSelect.appendChild(opt);
  }
  panel.appendChild(profileSelect);

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'secondary';
  applyBtn.textContent = t('instances.resources.apply');
  applyBtn.addEventListener('click', async () => {
    if (inst.status === 'running' && !confirm(t('instances.display.confirmRunning'))) return;
    const modules = ids.filter((id) => id === 'wifi-interno-virtwifi');
    if (encodeSelect.value) modules.push(encodeSelect.value);
    if (checks.hwdec.checked) modules.push('hwdec');
    if (checks.venus3d.checked) modules.push('venus3d');
    if (wifiChk.checked) modules.push('wifi-interno');
    if (gappsChk.checked) modules.push('gapps');
    if (armChk.checked) modules.push('arm-translation');
    if (auroraChk.checked) modules.push('aurora-store');
    for (const { id, chk } of userModuleChecks) if (chk.checked) modules.push(id);
    const bindHosts = netChecks.filter(({ chk }) => chk.checked).map(({ address }) => address);
    // Checked BEFORE disabling the button/calling the API -- this is a form mistake the user
    // can fix immediately, not a reason to touch the panel at all.
    if (bindHosts.length === 0) { alert(t('instances.network.selectAtLeastOne')); return; }
    applyBtn.disabled = true;
    try {
      await applyInstanceConfig(inst.id, {
        width: Number(inputs.width.value),
        height: Number(inputs.height.value),
        dpi: Number(inputs.dpi.value),
        fps: Number(inputs.fps.value),
        gpuMode: gpuSelect.value,
        killTimeoutMs: killInput.value === '' ? undefined : Number(killInput.value),
        modules,
        bindHosts,
        // Empty (cleared by hand) falls back to the instance's own current port, same
        // "omitted = keep it" convention as every other field here (instanceParams.parseAdbPort).
        adbPort: adbPortInput.value ? Number(adbPortInput.value) : undefined,
      });
      if (profileSelect.value !== current) await applyDeviceProfile(inst.id, profileSelect.value);
      if (knockChecks.length) {
        const knockRequiredHosts = knockChecks.filter(({ chk }) => chk.checked).map(({ address }) => address);
        await api(`/instances/${inst.id}/knock-hosts`, { method: 'PUT', body: JSON.stringify({ knockRequiredHosts }) });
      }
      // Only close/reload on success. On failure (e.g. a missing hwenc artifact) the panel
      // must stay exactly as the user left it -- reloading on every outcome used to rebuild
      // this panel from the instance's still-unchanged data, silently wiping every checkbox
      // the user had just ticked and making it look like "nothing happened" with no clue why.
      openRestartId = null;
      await loadInstances({ silent: true });
    } catch (e) {
      alert(e.message);
      applyBtn.disabled = false;
    }
  });
  panel.appendChild(applyBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = t('common.cancel');
  cancelBtn.addEventListener('click', () => {
    openRestartId = null;
    loadInstances({ silent: true });
  });
  panel.appendChild(cancelBtn);

  td.appendChild(panel);
  tr.appendChild(td);
  return tr;
}

// Raw module ids are already short and self-explanatory (same ids used in the Configure panel
// above and in the "new instance" form) -- a separate display-name map would be one more place to
// forget to update whenever a module is added (see the "wifi: off" bug this replaced). Shows
// everything in requiredModuleIds, including modules the image implied rather than the user
// picked (e.g. redroid-gralloc-fix) -- the point of this column is "what's actually loaded".
function buildModulesCell(inst) {
  const wrap = document.createElement('div');
  wrap.className = 'modules-cell-chips';
  const ids = inst.requiredModuleIds || [];
  if (ids.length === 0) {
    wrap.textContent = t('instances.modules.none');
    wrap.classList.add('muted');
    return wrap;
  }
  const watchdogs = new Map((inst.watchdogs || []).map((w) => [w.moduleId, w]));
  for (const id of ids) {
    const wd = watchdogs.get(id);
    if (wd) { wrap.appendChild(buildWatchdogChip(inst, wd)); continue; }
    const chip = document.createElement('span');
    chip.className = 'resource-chip';
    chip.textContent = id;
    wrap.appendChild(chip);
  }
  const openWd = openWatchdogKey && openWatchdogKey.startsWith(`${inst.id}:`)
    ? watchdogs.get(openWatchdogKey.slice(inst.id.length + 1)) : null;
  if (openWd) wrap.appendChild(buildWatchdogPanel(inst, openWd));
  return wrap;
}

// Watchdog modules (stage 7: cifi today) get a live on/off chip instead of a plain id
// (21/11/2026, asked by the user: "no tengo control real, y debería"). The backend already had
// pause/resume per instance; there was no way to reach it from the UI. Clicking the chip opens a
// small panel under the module chips with the last pass and an on/off button. Turning it on
// restarts the watchdog from zero and runs one pass right away (backend: resumeNow).
// `openWatchdogKey` = "<instanceId>:<moduleId>", kept across the table's periodic re-renders.
let openWatchdogKey = null;

function buildWatchdogChip(inst, wd) {
  const chip = document.createElement('span');
  chip.className = `resource-chip watchdog-chip ${wd.paused ? 'watchdog-off' : 'watchdog-on'}`;
  chip.textContent = `${wd.moduleId} ${wd.paused ? '○ off' : '● on'}`;
  chip.title = t('instances.watchdog.chipHint');
  chip.tabIndex = 0;
  const key = `${inst.id}:${wd.moduleId}`;
  const toggle = () => { openWatchdogKey = openWatchdogKey === key ? null : key; loadInstances({ silent: true }); };
  chip.addEventListener('click', toggle);
  chip.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  return chip;
}

function describeWatchdogLastPass(wd) {
  if (!wd.running) return t('instances.watchdog.notRunning');
  if (!wd.lastRunAt) return t('instances.watchdog.noPassYet', { minutes: Math.round(wd.intervalMs / 60000) });
  const when = new Date(wd.lastRunAt).toLocaleTimeString();
  return wd.lastOk
    ? t('instances.watchdog.lastPassOk', { time: when })
    : t('instances.watchdog.lastPassError', { time: when, error: wd.lastError || '?' });
}

function buildWatchdogPanel(inst, wd) {
  const panel = document.createElement('div');
  panel.className = 'watchdog-panel';
  const state = document.createElement('div');
  state.className = 'watchdog-panel-state';
  state.textContent = wd.paused ? t('instances.watchdog.stateOff') : t('instances.watchdog.stateOn', { minutes: Math.round(wd.intervalMs / 60000) });
  panel.appendChild(state);
  const last = document.createElement('div');
  last.className = `watchdog-panel-last${wd.lastOk === false ? ' watchdog-panel-error' : ''}`;
  last.textContent = describeWatchdogLastPass(wd);
  panel.appendChild(last);
  if (AuthUi.can('configure')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = wd.paused ? t('instances.watchdog.turnOn') : t('instances.watchdog.turnOff');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/instances/${encodeURIComponent(inst.id)}/watchdogs/${encodeURIComponent(wd.moduleId)}/${wd.paused ? 'resume' : 'pause'}`, { method: 'POST' });
        await loadInstances({ silent: true });
        // Turning on runs one pass right away; it takes a few seconds (open the app + taps), so
        // refresh once more to show its result without waiting for the next background poll.
        if (wd.paused) setTimeout(() => loadInstances({ silent: true }), 8000);
      } catch (e) {
        alert(e.message);
        btn.disabled = false;
      }
    });
    panel.appendChild(btn);
  }
  return panel;
}

// `inst.soporte` comes straight from the backend (GET /api/instances already attaches it per
// row, see instanceSupport.attachSupport -- one db load + one GPU detection for the whole
// list, not per instance). Absent only if the backend predates this (defensive fallback).
function buildSupportCell(inst) {
  const soporte = inst.soporte;
  const chip = document.createElement('span');
  chip.className = 'support-chip';
  if (!soporte) {
    chip.textContent = t('instances.soporte.unknown');
    return chip;
  }
  const niveles = {
    oficial: 'instances.soporte.oficial',
    'piezas-validadas': 'instances.soporte.piezasValidadas',
    comunidad: 'instances.soporte.comunidad',
    'sin-soporte': 'instances.soporte.sinSoporte',
  };
  const hints = {
    'piezas-validadas': 'instances.soporte.hintPiezasValidadas',
    comunidad: 'instances.soporte.hintComunidad',
    'sin-soporte': 'instances.soporte.hintSinSoporte',
  };
  chip.classList.add(soporte.nivel);
  chip.textContent = t(niveles[soporte.nivel] || soporte.nivel);
  if (soporte.nivel === 'oficial' && soporte.cobertura) {
    // #55: what the verdict rests on -- "Android 15 · host · renoir · gapps, hwenc, ..." -- and, when
    // this instance has fewer modules than that combination, which ones it lacks.
    const c = soporte.cobertura;
    const mods = [...(c.gapps ? ['gapps'] : []), ...c.modulos.filter((m) => m !== 'gapps')];
    const line = [`Android ${c.androidVersion}`, c.gpuMode, c.familia, mods.join(', ') || null].filter(Boolean).join(' · ');
    chip.title = `${t('instances.soporte.hintOficialBase', { combo: c.combinacion })}\n${line}`
      + (c.exacta ? '' : `\n${t('instances.soporte.hintOficialSubset', { missing: c.faltan.join(', ') })}`);
  } else if (soporte.nivel === 'oficial') {
    chip.title = t('instances.soporte.hintOficial', { combo: soporte.combinacion || '' });
  } else {
    const reasons = (soporte.motivos || []).join('; ');
    chip.title = t(hints[soporte.nivel] || 'instances.soporte.hintSinSoporte', { reasons });
  }
  return chip;
}

let openStorageId = null;
const storageCache = {}; // inst.id -> { volumeName, mountpoint } | { error } -- fetched on demand (needs a live docker inspect, not already in the /instances payload), kept around so toggling closed and back open doesn't re-fetch.

// Same toggle pattern as openStorageId, for the "open ADB access" row (docs/ROADMAP.md Phase
// 9) -- a routine, frequent action (every time someone wants to connect), not a configuration
// change, so it lives next to "Storage" rather than inside the Configure panel.
let openAdbAccessId = null;

// Stage-7 "user modules" (see loadUserModules's own comment -- CIFI today, discovered by
// etapa rather than hardcoded) also need to be toggleable from the Configure panel, not only
// at creation. Fetched once like hostCoreCount, not per instance -- the catalog is the same for
// everyone's panel.
let userModulesCache = null;
async function loadUserModulesCache() {
  if (userModulesCache !== null) return userModulesCache;
  userModulesCache = await api('/modules').then(
    (list) => list.filter((m) => Array.isArray(m.etapa) && m.etapa.includes(7)),
  ).catch(() => []);
  return userModulesCache;
}

// Host network interfaces (docs/ROADMAP.md Phase 6), for the Configure panel's "Network"
// sub-section -- same lazy-fetch-once pattern as loadUserModulesCache, the host's interface
// list does not change per instance.
let networkInterfacesCache = null;
async function loadNetworkInterfacesCache() {
  if (networkInterfacesCache !== null) return networkInterfacesCache;
  networkInterfacesCache = await api('/network/interfaces').catch(() => []);
  return networkInterfacesCache;
}
let backupsCache = null; // not per-instance -- GET /api/backups is a global list (see backend/src/routes/backups.js); null means "not fetched yet", reset to null after a create/restore so the next render picks up the change.

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n;
  let u = -1;
  do { v /= 1024; u += 1; } while (v >= 1024 && u < units.length - 1);
  return `${v.toFixed(1)} ${units[u]}`;
}

// 1.0.0-beta.8: backup and restore are background jobs (backend lib/backupJobs.js) -- the request
// answers right away and the panel follows GET /instances/:id/backup-job until it ends.
const backupJobs = {}; // instanceId -> last job seen
const backupJobPollers = {};

function followBackupJob(inst) {
  if (backupJobPollers[inst.id]) return;
  backupJobPollers[inst.id] = setInterval(async () => {
    let job;
    try { job = await api(`/instances/${inst.id}/backup-job`); } catch (e) { job = null; }
    const before = backupJobs[inst.id];
    backupJobs[inst.id] = job;
    if (!job || job.state !== 'running') {
      clearInterval(backupJobPollers[inst.id]);
      delete backupJobPollers[inst.id];
      backupsCache = null;
      if (openStorageId === inst.id) backupsCache = await api('/backups').catch(() => []);
      if (job && before && before.state === 'running') reportBackupJobEnd(inst, job);
    }
    loadInstances({ silent: true });
  }, 1500);
}

function reportBackupJobEnd(inst, job) {
  if (job.state === 'error') { alert(t('instances.storage.jobFailed', { kind: job.kind, name: inst.name, msg: job.error })); return; }
  const r = job.result || {};
  if (job.kind === 'restore') {
    alert(r.warnings && r.warnings.length ? r.warnings.join('\n\n') : t('instances.storage.restoreNoWarnings'));
    return;
  }
  const lines = [t('instances.storage.backupDone', { file: r.file })];
  if (r.live) lines.push(t('instances.storage.backupWasLive'));
  if (r.restartError) lines.push(t('instances.storage.backupRestartError', { msg: r.restartError }));
  if (r.pruned && r.pruned.length) lines.push(t('instances.storage.backupPruned', { n: r.pruned.length }));
  alert(lines.join('\n\n'));
}

function backupJobText(job) {
  const secs = Math.round((job.elapsedMs || 0) / 1000);
  const elapsed = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
  const phase = t(`instances.storage.phase.${job.phase || job.kind}`);
  if (job.phase === 'archiving') {
    const done = formatBytes(job.bytesDone || 0);
    return job.bytesTotal
      ? t('instances.storage.progressOf', { phase, done, total: formatBytes(job.bytesTotal), elapsed })
      : t('instances.storage.progress', { phase, done, elapsed });
  }
  return t('instances.storage.progressPhase', { phase, elapsed });
}

async function createBackupNow(inst, btn, stopFirst) {
  btn.disabled = true;
  try {
    backupJobs[inst.id] = await api(`/instances/${inst.id}/backup`, { method: 'POST', body: JSON.stringify({ stopFirst }) });
    followBackupJob(inst);
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    loadInstances({ silent: true });
  }
}

async function restoreBackupOnto(inst, file, resetIdentity, btn) {
  if (!confirm(t('instances.storage.restoreConfirm', { file, name: inst.name }))) return;
  btn.disabled = true;
  try {
    backupJobs[inst.id] = await api(`/instances/${inst.id}/restore`, {
      method: 'POST', body: JSON.stringify({ file, resetIdentity }),
    });
    followBackupJob(inst);
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
    loadInstances({ silent: true });
  }
}

async function deleteBackupFile(file, btn) {
  if (!confirm(t('instances.storage.deleteConfirm', { file }))) return;
  btn.disabled = true;
  try {
    await api(`/backups/${encodeURIComponent(file)}`, { method: 'DELETE' });
    backupsCache = null;
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
  } finally {
    loadInstances({ silent: true });
  }
}

// Backups are a global pool (any instance can restore from any backup -- see
// routes/backups.js), so this is the same list/markup regardless of which instance's panel
// is open; only the Restore target (and the running-state check the backend itself enforces)
// is instance-specific.
function buildBackupsSection(inst) {
  const wrap = document.createElement('div');
  const header = document.createElement('div');
  header.className = 'resources-edit-header';
  header.textContent = t('instances.storage.backupsHeader');
  wrap.appendChild(header);

  // Backup/restore/delete are gated on "backup-restore" (docs/ROADMAP.md Phase 7) -- the
  // volume info and the list of what exists above/below stay visible to anyone who can see the
  // instance at all (read-only, not sensitive), only the actions that change something disappear.
  const job = backupJobs[inst.id];
  const jobRunning = !!job && job.state === 'running';
  if (jobRunning) {
    const p = document.createElement('p');
    p.className = 'backup-progress';
    p.textContent = backupJobText(job);
    wrap.appendChild(p);
  } else if (AuthUi.can('backup-restore')) {
    // 1.0.0-beta.8: a running instance gets two choices -- stop it for the backup (consistent) or
    // copy it live (its databases may be caught half written; the restore is where that shows up).
    const running = inst.status === 'running';
    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'secondary';
    createBtn.textContent = t(running ? 'instances.storage.createBackupStopFirst' : 'instances.storage.createBackup');
    createBtn.addEventListener('click', () => createBackupNow(inst, createBtn, running));
    wrap.appendChild(createBtn);
    if (running) {
      const liveBtn = document.createElement('button');
      liveBtn.type = 'button';
      liveBtn.className = 'secondary';
      liveBtn.textContent = t('instances.storage.createBackupLive');
      liveBtn.addEventListener('click', () => {
        if (confirm(t('instances.storage.liveConfirm'))) createBackupNow(inst, liveBtn, false);
      });
      wrap.appendChild(liveBtn);
      const hint = document.createElement('p');
      hint.className = 'muted';
      hint.textContent = t('instances.storage.liveHint');
      wrap.appendChild(hint);
    }
  }

  if (backupsCache === null) {
    wrap.appendChild(document.createTextNode(t('instances.storage.loading')));
    return wrap;
  }
  if (backupsCache.length === 0) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = t('instances.storage.noBackups');
    wrap.appendChild(p);
    return wrap;
  }

  const resetLabel = document.createElement('label');
  resetLabel.className = 'contract-checkbox';
  const resetChk = document.createElement('input');
  resetChk.type = 'checkbox';
  resetLabel.appendChild(resetChk);
  resetLabel.appendChild(document.createTextNode(t('instances.storage.resetIdentity')));
  wrap.appendChild(resetLabel);

  const ul = document.createElement('ul');
  for (const b of backupsCache) {
    const li = document.createElement('li');
    const when = b.meta?.createdAt ? new Date(b.meta.createdAt).toLocaleString() : '?';
    const fromImage = b.meta?.dockerImage ? ` · ${b.meta.dockerImage}` : '';
    const code = document.createElement('code');
    code.textContent = b.file;
    const info = document.createElement('span');
    info.className = 'muted';
    info.textContent = ` (${formatBytes(b.sizeBytes)}, ${when}${fromImage}) `;
    li.append(code, ' ', info);
    if (AuthUi.can('backup-restore') && !jobRunning) {
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'secondary';
      restoreBtn.textContent = t('instances.storage.restore');
      restoreBtn.addEventListener('click', () => restoreBackupOnto(inst, b.file, resetChk.checked, restoreBtn));
      li.appendChild(restoreBtn);
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'secondary';
      deleteBtn.textContent = t('instances.storage.delete');
      deleteBtn.addEventListener('click', () => deleteBackupFile(b.file, deleteBtn));
      li.appendChild(deleteBtn);
    }
    ul.appendChild(li);
  }
  wrap.appendChild(ul);
  return wrap;
}

// Read-only: where this instance's /data really lives on the host. Fetched on demand (not
// batched into loadInstances' periodic poll, unlike soporte -- this is a live `docker volume
// inspect`, only worth paying for when someone actually opens the panel) and cached per
// instance id so re-opening it doesn't hit the backend again.
function buildStorageEditRow(inst) {
  const tr = document.createElement('tr');
  tr.className = 'edit-row';
  const td = document.createElement('td');
  td.colSpan = 1;
  const panel = document.createElement('div');
  panel.className = 'resources-edit-panel';

  const header = document.createElement('div');
  header.className = 'resources-edit-header';
  header.textContent = t('instances.storage.header');
  panel.appendChild(header);

  const info = storageCache[inst.id];
  if (!info) {
    panel.appendChild(document.createTextNode(t('instances.storage.loading')));
  } else if (info.error || !info.mountpoint) {
    panel.appendChild(document.createTextNode(t('instances.storage.unavailable')));
  } else {
    const p1 = document.createElement('p');
    p1.innerHTML = `<strong>${t('instances.storage.volume')}:</strong> <code>${info.volumeName}</code>`;
    const p2 = document.createElement('p');
    p2.innerHTML = `<strong>${t('instances.storage.path')}:</strong> <code>${info.mountpoint}</code>`;
    panel.appendChild(p1);
    panel.appendChild(p2);
  }

  panel.appendChild(buildBackupsSection(inst));

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = t('common.cancel');
  closeBtn.addEventListener('click', () => {
    openStorageId = null;
    loadInstances({ silent: true });
  });
  panel.appendChild(closeBtn);

  td.appendChild(panel);
  tr.appendChild(td);
  return tr;
}

// Which "reachability family" an IPv4 address falls into -- used only to pick which flavor of
// hint buildLocalIpHelp() below shows (Tailscale's own CGNAT range vs. a private LAN), not to
// filter or verify anything. Tried first actually filtering real candidates gathered in-page via
// WebRTC's old ICE-candidate leak -- confirmed live (08/11/2026) across Firefox ESR (does not
// leak at all for this user's profile) and documented separately for Chrome/Edge/Brave (mDNS-
// obfuscate it) and Safari (never exposed it): no major browser still gives a page this
// information, so there is nothing left in-page to filter. See buildLocalIpHelp for what this
// feeds into instead.
function ipFamily(ip) {
  const octets = String(ip).split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
  const [a, b] = octets;
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  return null;
}

// Hands the user a command to run in THEIR OWN terminal instead of trying (and failing, see
// ipFamily's comment above) to read their local IP from inside the page -- the OS itself is the
// only thing left that still knows this answer. A collapsed <details> rather than always-visible
// text: this is a fallback for the uncommon case of not already knowing your own device's address,
// not something every admin needs to see on every single row.
function buildLocalIpHelp(host) {
  const details = document.createElement('details');
  details.className = 'muted';
  const summary = document.createElement('summary');
  summary.textContent = t('instances.knock.ipHelpSummary');
  details.appendChild(summary);

  const family = ipFamily(host);
  const note = document.createElement('div');
  note.textContent = family === 'tailscale' ? t('instances.knock.ipHelpTailscale')
    : family === 'private' ? t('instances.knock.ipHelpPrivate')
      : t('instances.knock.ipHelpGeneric');
  details.appendChild(note);

  // One command per OS, each already filtered to "an actual interface address", not every line
  // ipconfig/ifconfig would otherwise print -- the user still has to pick the right one out of
  // however many it shows (the `note` above says which prefix to look for), this just saves them
  // from a wall of unrelated adapter/DNS/subnet-mask output first.
  for (const { label, cmd } of [
    { label: 'Linux', cmd: "hostname -I | tr ' ' '\\n'" },
    { label: 'macOS', cmd: 'ifconfig | grep "inet " | grep -v 127.0.0.1' },
    { label: 'Windows', cmd: 'ipconfig | findstr IPv4' },
  ]) {
    const row = document.createElement('div');
    row.appendChild(document.createTextNode(`${label}: `));
    const code = document.createElement('code');
    code.textContent = cmd;
    row.appendChild(code);
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'secondary';
    copyBtn.textContent = t('instances.knock.ipHelpCopy');
    copyBtn.addEventListener('click', () => {
      navigator.clipboard?.writeText(cmd).then(() => {
        copyBtn.textContent = t('instances.knock.ipHelpCopied');
        setTimeout(() => { copyBtn.textContent = t('instances.knock.ipHelpCopy'); }, 1500);
      }).catch(() => {});
    });
    row.appendChild(copyBtn);
    details.appendChild(row);
  }
  return details;
}

// The actual "open access" controls (docs/ROADMAP.md Phase 9) -- which interfaces are gated at
// all is decided in the Configure panel (rare, admin-y); this row is the frequent action of
// actually opening one, one per `knockRequiredHosts` entry, same toggle pattern as
// buildStorageEditRow (openAdbAccessId instead of openStorageId).
function buildAdbAccessEditRow(inst) {
  const tr = document.createElement('tr');
  tr.className = 'edit-row';
  const td = document.createElement('td');
  td.colSpan = 1;
  const panel = document.createElement('div');
  panel.className = 'resources-edit-panel';

  const header = document.createElement('div');
  header.className = 'resources-edit-header';
  header.textContent = t('instances.knock.header');
  panel.appendChild(header);

  for (const host of (inst.knockRequiredHosts || [])) {
    const row = document.createElement('div');
    row.className = 'display-edit-field';

    // Read-only -- this is the instance's own fixed listening address (docker-published, set in
    // the Configure panel), never something to type here. Said explicitly (08/11/2026): the
    // field below it looked editable enough that it was not obvious this one line above it is a
    // completely different, fixed thing.
    const serverLabel = document.createElement('div');
    serverLabel.textContent = t('instances.knock.serverListensOn', { address: host });
    row.appendChild(serverLabel);

    const ipFieldLabel = document.createElement('div');
    ipFieldLabel.textContent = t('instances.knock.connectFromLabel');
    row.appendChild(ipFieldLabel);

    const ipInput = document.createElement('input');
    ipInput.type = 'text';
    ipInput.placeholder = t('instances.knock.ipPlaceholder');
    // Wider than .display-edit-field's shared 6em default (style.css) -- 6em is not enough room
    // to comfortably read/type a full IPv4 address in this one.
    ipInput.style.width = '10em';
    row.appendChild(ipInput);
    row.appendChild(buildLocalIpHelp(host));

    const ipHint = document.createElement('div');
    ipHint.className = 'muted';
    ipHint.textContent = t('instances.knock.ipHint');
    row.appendChild(ipHint);

    const minutesInput = document.createElement('input');
    minutesInput.type = 'number';
    minutesInput.min = '1';
    minutesInput.value = '1';
    minutesInput.style.width = '4em';
    row.appendChild(minutesInput);
    row.appendChild(document.createTextNode(t('instances.knock.minutesLabel')));

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'secondary';
    openBtn.textContent = t('instances.knock.open');
    row.appendChild(openBtn);

    const stateLine = document.createElement('div');
    row.appendChild(stateLine);

    const warnLine = document.createElement('div');
    warnLine.className = 'resources-warn resources-warn-error';
    warnLine.style.display = 'none';
    warnLine.textContent = t('instances.knock.longWindowWarn');
    row.appendChild(warnLine);

    const renderState = (state) => {
      stateLine.textContent = (state && state.open)
        ? t('instances.knock.stateOpenUntil', { time: new Date(state.openUntil).toLocaleTimeString() })
        : t('instances.knock.stateClosed');
    };

    api(`/instances/${inst.id}/adb-access?hostIp=${encodeURIComponent(host)}`)
      .then((state) => renderState(state))
      .catch(() => {});

    openBtn.addEventListener('click', async () => {
      openBtn.disabled = true;
      try {
        const minutes = Number(minutesInput.value) || 1;
        warnLine.style.display = minutes > 1 ? '' : 'none';
        const body = { hostIp: host, minutes };
        if (ipInput.value) body.sourceIp = ipInput.value;
        const state = await api(`/instances/${inst.id}/adb-access`, { method: 'POST', body: JSON.stringify(body) });
        renderState(state);
      } catch (err) {
        stateLine.textContent = err.message;
      } finally {
        openBtn.disabled = false;
      }
    });

    panel.appendChild(row);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = t('common.cancel');
  closeBtn.addEventListener('click', () => {
    openAdbAccessId = null;
    loadInstances({ silent: true });
  });
  panel.appendChild(closeBtn);

  td.appendChild(panel);
  tr.appendChild(td);
  return tr;
}

// `silent`: the periodic refresh does not flash "Loading..." over the table.
// Instances redesign (24/10/2026): each instance renders as a pair of rows, not a row of
// columns -- see the CSS comment above .instance-primary/.instance-secondary. Row 1 (bigger
// font) is "I already know how this is set up, just let me connect": name, status, address.
// Row 2 (smaller) is everything else -- info chips AND every button, including the ones that
// used to sit in their own always-visible column (device profile, register/mark-registered).
// #57: edit panels exist only in the Full view's table, and a rename only in an instance's row: one
// whose row is not on screen any more is closed, so it does not hold the refresh back. Only when it
// is missing on two checks in a row: right after a click opens a panel, it is not drawn yet.
let missingLastCheck = new Set();
function forgetPanelsNotOnScreen() {
  const panelOnScreen = (id) => instanceViewMode === 'full'
    && document.querySelector(`#instances-table tr[data-edit-row="${CSS.escape(id)}"]`) !== null;
  const open = {
    resources: [openNoRestartId, panelOnScreen], restart: [openRestartId, panelOnScreen],
    owners: [openOwnersId, panelOnScreen], storage: [openStorageId, panelOnScreen],
    adb: [openAdbAccessId, panelOnScreen],
    rename: [openRenameId, (id) => document.querySelector(`input[data-rename-for="${CSS.escape(id)}"]`) !== null],
  };
  const missing = new Set();
  for (const [name, [id, onScreen]] of Object.entries(open)) {
    if (id === null || onScreen(id)) continue;
    const key = `${name}:${id}`;
    if (!missingLastCheck.has(key)) { missing.add(key); continue; }
    if (name === 'resources') openNoRestartId = null;
    else if (name === 'restart') openRestartId = null;
    else if (name === 'owners') openOwnersId = null;
    else if (name === 'storage') openStorageId = null;
    else if (name === 'adb') openAdbAccessId = null;
    else openRenameId = null;
  }
  missingLastCheck = missing;
}

async function loadInstances({ silent = false, fromCache = false, keepEditRows = false } = {}) {
  const table = $('#instances-table');
  const tbody = $('#instances-table tbody');
  const grid = $('#instances-grid');
  const stoppedGrid = $('#instances-grid-stopped');
  const filterEmpty = $('#instances-filter-empty');
  const isViewers = instanceViewMode === 'viewers';
  table.hidden = isViewers;
  grid.hidden = !isViewers;
  $('#viewers-size-control').hidden = !isViewers;
  // The page is capped at 960px for reading; the viewers grid gets the whole window (1.0.0-beta.6:
  // with 3 or 4 per row it split those same 960px and left the sides empty).
  document.querySelector('main').classList.toggle('main-wide', isViewers);
  const target = isViewers ? grid : tbody;
  if (!silent) target.innerHTML = isViewers ? `<p>${t('common.loading')}</p>` : `<tr><td>${t('common.loading')}</td></tr>`;
  try {
    const instances = (fromCache && lastInstances) ? lastInstances : await api('/instances');
    lastInstances = instances;
    // Which previews have to stay open after this draw: only the ones actually drawn below (an
    // instance hidden by the filter, or deleted, gets its session closed by the sweep at the end).
    const keepMounted = new Set();
    const mountPreview = (container, id, size) => { keepMounted.add(id); Viewer.mountPreview(container, id, size); };
    const busyIds = new Set(Object.keys(backupJobs).filter((id) => backupJobs[id] && backupJobs[id].state === 'running'));
    const { visible, counts } = InstanceFilter.apply(instances, {
      filter: instanceFilter, query: $('#instances-search').value, hideLocked: hideLockedInstances, busyIds, sort: instanceSort,
    });
    $$('[data-instance-filter]').forEach((b) => { b.querySelector('.filter-count').textContent = String(counts[b.dataset.instanceFilter]); });
    filterEmpty.hidden = !(instances.length > 0 && visible.length === 0);
    if (visible.length === 0) {
      target.innerHTML = instances.length === 0
        ? (isViewers ? `<p>${t('instances.none')}</p>` : `<tr><td>${t('instances.none')}</td></tr>`)
        : '';
      stoppedGrid.replaceChildren();
      stoppedGrid.hidden = true;
      for (const id of Viewer.mountedIds()) Viewer.unmountPreview(id);
      return;
    }
    // Built off-screen and swapped in one go, so a refresh never leaves the table/grid half drawn.
    const rows = document.createDocumentFragment();
    const cards = document.createDocumentFragment();
    const stoppedCards = document.createDocumentFragment();
    const viewerCards = []; // running cards of the viewers grid: laid out after the loop
    for (const inst of visible) {
      const state = InstanceState.describe(inst.status);

      // Shared across all three view modes -- "mínimo" and "visores" need exactly the same
      // start/stop/restart/delete buttons "completo" already builds, just inside a smaller
      // container with nothing else around them. Defined once per instance so the three modes
      // below never hand-roll their own copy of the recreate/confirm/alert/reload logic.
      const mk = (label, action) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.className = 'secondary';
        b.dataset.action = action;
        b.addEventListener('click', async () => {
          b.disabled = true;
          try {
            await api(`/instances/${inst.id}/${action}`, { method: 'POST' });
          } catch (e) {
            alert(e.message);
          } finally {
            b.disabled = false;
            await loadInstances({ silent: true });
          }
        });
        return b;
      };
      const buildDeleteBtn = () => {
        const del = document.createElement('button');
        del.textContent = t('instances.delete');
        del.dataset.action = 'delete';
        del.className = 'secondary';
        del.addEventListener('click', async () => {
          if (!confirm(t('instances.confirmDelete', { name: inst.name }))) return;
          try {
            await api(`/instances/${inst.id}`, { method: 'DELETE' });
            await loadInstances({ silent: true });
          } catch (e) {
            alert(e.message);
          }
        });
        return del;
      };
      // Locked instances (1.0.0-beta.4): start/restart/delete stay visible but disabled, with
      // the lock's reason as their tooltip, so it is obvious WHY they do nothing.
      const lockedHint = inst.locked
        ? t('instances.lock.hint', { reason: inst.locked.reason || t('instances.lock.noReason'), by: inst.locked.by || '?', at: inst.locked.at ? new Date(inst.locked.at).toLocaleString() : '?' })
        : null;
      const disableForLock = (btn) => { btn.disabled = true; btn.title = lockedHint; return btn; };
      const buildLockBtn = () => {
        const b = document.createElement('button');
        b.className = 'secondary';
        b.dataset.action = inst.locked ? 'unlock' : 'lock';
        if (inst.locked) {
          b.textContent = `🔓 ${t('instances.lock.unlock')}`;
          b.addEventListener('click', async () => {
            if (!confirm(t('instances.lock.confirmUnlock', { name: inst.name }))) return;
            try { await api(`/instances/${inst.id}/unlock`, { method: 'POST' }); } catch (e) { alert(e.message); }
            await loadInstances({ silent: true });
          });
        } else {
          b.textContent = `🔒 ${t('instances.lock.lock')}`;
          b.title = t('instances.lock.lockHint');
          b.addEventListener('click', async () => {
            const reason = prompt(t('instances.lock.promptReason', { name: inst.name }));
            if (reason === null) return; // cancelled
            b.disabled = true;
            try { await api(`/instances/${inst.id}/lock`, { method: 'POST', body: JSON.stringify({ reason }) }); } catch (e) { alert(e.message); }
            await loadInstances({ silent: true });
          });
        }
        return b;
      };
      // Only the actions that make sense for the current state (see instanceState.js).
      const appendActionButtons = (container, { withDelete = true } = {}) => {
        for (const action of state.actions) {
          if (action === 'delete') {
            if (!withDelete) continue;
            if (AuthUi.can('delete')) container.appendChild(inst.locked ? disableForLock(buildDeleteBtn()) : buildDeleteBtn());
          } else if (AuthUi.can('start-stop')) {
            const btn = mk(t(`instances.${action}`), action);
            container.appendChild(inst.locked && (action === 'start' || action === 'restart') ? disableForLock(btn) : btn);
          }
        }
        if (AuthUi.can('configure')) container.appendChild(buildLockBtn());
      };
      // The viewers cards show their buttons as icons only (1.0.0-rc.2): a card is as narrow as its
      // preview. The words stay in the tooltip, ahead of any reason already there (a lock's).
      const ACTION_ICONS = { start: '▶', stop: '■', restart: '↻', delete: '🗑', lock: '🔒', unlock: '🔓' };
      const iconizeButtons = (container) => {
        for (const b of container.querySelectorAll('button[data-action]')) {
          const icon = ACTION_ICONS[b.dataset.action];
          if (!icon) continue;
          const words = b.textContent.replace(/^[🔒🔓]\s*/u, '');
          b.title = b.title ? `${words} — ${b.title}` : words;
          b.textContent = icon;
          b.classList.add('icon-button');
        }
      };
      const buildLockChip = () => {
        const chip = document.createElement('span');
        chip.className = 'resource-chip lock-chip';
        chip.textContent = `🔒 ${t('instances.lock.chip')}`;
        chip.title = lockedHint;
        return chip;
      };
      // The expanded viewer button, shared by the "full" rows and the "viewers" cards (1.0.0-beta.5:
      // the cards had no way to open it).
      const buildExpandBtn = () => {
        const expandBtn = document.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'icon-button';
        expandBtn.textContent = '⛶';
        expandBtn.title = t('instances.viewer.expandHint');
        expandBtn.addEventListener('click', () => ViewerExpanded.open(inst.id));
        return expandBtn;
      };
      // "Open in local scrcpy" (1.0.0-beta.5) -- only when this browser passed the launcher test and
      // has it turned on (frontend/scrcpyLauncher.js), and only for a running instance. A plain link:
      // the browser hands scrcpy-redroid:// to the local launcher.
      const buildScrcpyBtn = () => {
        if (!ScrcpyLauncher.isEnabled() || inst.status !== 'running') return null;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'icon-button scrcpy-link';
        btn.textContent = '\u{1F4F2}'; // 📲
        // Found live 22/11/2026: an instance published only on 127.0.0.1 (no network interface turned
        // on) cannot be reached from any other computer -- the launcher could only fail. Shown
        // disabled with the reason instead of hidden, so it is clear why.
        const exposed = (inst.bindHosts || []).some((h) => h !== '127.0.0.1' && h !== '::1' && h !== 'localhost');
        if (!exposed) {
          btn.disabled = true;
          btn.title = t('instances.viewer.scrcpyNotExposed');
          return btn;
        }
        btn.title = t('instances.viewer.scrcpyHint');
        // Same hand-off as the launcher test (a programmatic link click), not a visible <a>: a real
        // link click opened an empty tab showing the scrcpy-redroid:// URL in Firefox.
        // #34: "adjust first" shows the instance's profile before opening; "direct" opens right away.
        btn.addEventListener('click', () => {
          if (inst.scrcpyProfile && inst.scrcpyProfile.mode === 'adjust') ScrcpyProfileDialog.open(inst, 'launch');
          else ScrcpyLauncher.open(inst);
        });
        return btn;
      };
      const buildAddressSpan = (className) => {
        const address = `${adbHost()}:${inst.adbPort}`;
        const addrSpan = document.createElement('span');
        addrSpan.className = className;
        addrSpan.textContent = address;
        addrSpan.title = t('instances.addressCopyHint');
        addrSpan.addEventListener('click', async () => {
          const ok = await copyText(address);
          addrSpan.textContent = ok ? t('instances.copied') : t('instances.copyFailed');
          setTimeout(() => { addrSpan.textContent = address; }, 1500);
        });
        return addrSpan;
      };

      if (instanceViewMode === 'minimal') {
        // "Mínimo" (15/11/2026) -- name, address, start/stop/restart/delete, nothing else: no
        // chips, no viewer, no edit panels, no rename -- explicitly, "para el que no quiere
        // saber nada de nada". One compact row per instance instead of "completo"'s row-pair.
        const trMin = document.createElement('tr');
        trMin.className = 'instance-row-minimal';
        const tdMin = document.createElement('td');
        const minWrap = document.createElement('div');
        minWrap.className = 'instance-minimal';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'instance-name';
        nameSpan.textContent = inst.name;
        minWrap.appendChild(nameSpan);
        if (inst.locked) minWrap.appendChild(buildLockChip());
        minWrap.appendChild(buildAddressSpan('instance-minimal-address'));

        const minButtons = document.createElement('div');
        minButtons.className = 'instance-minimal-buttons';
        appendActionButtons(minButtons);
        minWrap.appendChild(minButtons);

        tdMin.appendChild(minWrap);
        trMin.appendChild(tdMin);
        rows.appendChild(trMin);
        continue;
      }

      if (instanceViewMode === 'viewers') {
        // "Visores" (15/11/2026) -- a grid card per instance: name, address, its own live
        // live preview (always mounted here, independent of the "completo" tab's per-row 👁
        // toggle -- showing the preview IS this view's whole point), and the same action
        // buttons as every other mode.
        if (inst.status !== 'running') {
          // Not running: no image to show (1.0.0-beta.9) -- a small card in the strip under the
          // previews, with its state and the start button, instead of an empty tile.
          const small = document.createElement('div');
          small.className = 'instance-card instance-card-stopped';
          const smallName = document.createElement('span');
          smallName.className = 'instance-card-name';
          smallName.textContent = inst.name;
          small.appendChild(smallName);
          const smallStatus = document.createElement('span');
          smallStatus.className = 'instance-status';
          smallStatus.innerHTML = `<span class="status-dot ${state.tone}"></span>${t('instances.status.' + state.key)}`;
          small.appendChild(smallStatus);
          if (inst.locked) small.appendChild(buildLockChip());
          const smallButtons = document.createElement('div');
          smallButtons.className = 'instance-card-buttons';
          appendActionButtons(smallButtons);
          iconizeButtons(smallButtons);
          small.appendChild(smallButtons);
          stoppedCards.appendChild(small);
          continue;
        }
        const card = document.createElement('div');
        card.className = 'instance-card';
        // The shape on screen right now (the live frames) when known, else the configured one.
        const { w, h } = Viewer.frameSize(inst.id) || ViewersLayout.dims(inst.display);
        let viewerWrap = null;

        const nameDiv = document.createElement('div');
        nameDiv.className = 'instance-card-name';
        nameDiv.textContent = inst.name;
        nameDiv.title = inst.name; // the card can be narrower than the name (cut with "…")
        card.appendChild(nameDiv);
        if (inst.locked) card.appendChild(buildLockChip());
        card.appendChild(buildAddressSpan('instance-card-address'));

        if (AuthUi.can('view')) {
          viewerWrap = document.createElement('div');
          viewerWrap.className = 'instance-card-viewer';
          card.appendChild(viewerWrap); // the preview is mounted after the loop, at its own size
        }

        // ⛶ and 📲 in the same row as start/stop/restart/delete/lock (1.0.0-beta.6), not a row of
        // their own under the preview.
        const cardButtons = document.createElement('div');
        cardButtons.className = 'instance-card-buttons';
        if (AuthUi.can('view')) {
          cardButtons.appendChild(buildExpandBtn());
          const scrcpyBtn = buildScrcpyBtn();
          if (scrcpyBtn) cardButtons.appendChild(scrcpyBtn);
        }
        appendActionButtons(cardButtons);
        iconizeButtons(cardButtons);
        card.appendChild(cardButtons);

        viewerCards.push({ id: inst.id, w, h, card, viewerWrap });
        continue;
      }

      // --- "Completo" (default, unchanged) ---
      // Row 1: name, status, address (host:adbPort -- click to copy, same as the Android
      // ID copy-on-click pattern) ---
      const trPrimary = document.createElement('tr');
      trPrimary.dataset.instanceRow = inst.id;
      trPrimary.className = 'instance-row-primary';
      const tdPrimary = document.createElement('td');
      const primary = document.createElement('div');
      primary.className = 'instance-primary';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'instance-name';
      nameSpan.textContent = inst.name;
      primary.appendChild(nameSpan);

      // Renaming is a plain metadata update on the backend (PUT /:id/name, no recreate) --
      // same permission tier as the rest of the Configure panel, not its own capability.
      if (AuthUi.can('configure')) {
        const renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.className = 'icon-button';
        renameBtn.textContent = '✎';
        renameBtn.title = t('instances.rename.hint');
        renameBtn.addEventListener('click', () => {
          const nameInput = document.createElement('input');
          nameInput.type = 'text';
          nameInput.value = inst.name;
          nameInput.className = 'instance-name-edit';
          nameInput.dataset.renameFor = inst.id;
          nameInput.maxLength = 40;

          const saveBtn = document.createElement('button');
          saveBtn.type = 'button';
          saveBtn.textContent = t('common.save');
          const cancelEditBtn = document.createElement('button');
          cancelEditBtn.type = 'button';
          cancelEditBtn.textContent = t('common.cancel');

          openRenameId = inst.id;
          const restore = () => {
            openRenameId = null;
            nameInput.replaceWith(nameSpan);
            saveBtn.remove();
            cancelEditBtn.remove();
            renameBtn.hidden = false;
          };
          cancelEditBtn.addEventListener('click', restore);

          const save = async () => {
            const newName = normalizeInstanceName(nameInput.value);
            if (!newName || newName === inst.name) { restore(); return; }
            saveBtn.disabled = true;
            try {
              await api(`/instances/${inst.id}/name`, { method: 'PUT', body: JSON.stringify({ name: newName }) });
              openRenameId = null;
              await loadInstances({ silent: true });
            } catch (e) {
              alert(e.message);
              saveBtn.disabled = false;
            }
          };
          saveBtn.addEventListener('click', save);
          nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') restore();
          });

          nameSpan.replaceWith(nameInput);
          renameBtn.hidden = true;
          nameInput.after(saveBtn, cancelEditBtn);
          nameInput.focus();
          nameInput.select();
        });
        primary.appendChild(renameBtn);
      }

      const statusSpan = document.createElement('span');
      statusSpan.className = 'instance-status';
      statusSpan.innerHTML = `<span class="status-dot ${state.tone}"></span>${t('instances.status.' + state.key)}`;
      primary.appendChild(statusSpan);
      if (inst.locked) primary.appendChild(buildLockChip());

      // Everyday actions at the right of the first line (1.0.0-beta.12); everything that manages
      // the instance (resources, configure, owners, storage, ADB access, delete) is in the ⚙ menu.
      const primaryActions = document.createElement('div');
      primaryActions.className = 'instance-primary-actions';
      appendActionButtons(primaryActions, { withDelete: false });
      const manageItems = [];
      primary.appendChild(primaryActions);

      tdPrimary.appendChild(primary);
      // The ADB address on a line of its own, under the name and the buttons (1.0.0-beta.12).
      const addressLine = document.createElement('div');
      addressLine.className = 'instance-address-line';
      addressLine.appendChild(buildAddressSpan('instance-address'));
      tdPrimary.appendChild(addressLine);
      trPrimary.appendChild(tdPrimary);

      // Viewer column (eye toggle, inline preview, expand button) -- a column of its own
      // instead of mixed into the chips flow (found for real 17/11/2026: a 160px preview sitting
      // inline among text chips forced "completo" rows to wrap tall). rowspan=2 so this one cell
      // sits beside BOTH row 1 (name/status) and row 2 (chips) as a single block, same visual
      // height as the two rows combined, no matter whether the preview is on or off.
      if (AuthUi.can('view')) {
        const tdViewer = document.createElement('td');
        tdViewer.className = 'instance-viewer-cell';
        tdViewer.rowSpan = 2;
        const viewerCol = document.createElement('div');
        viewerCol.className = 'instance-viewer-col';

        const viewerBtns = document.createElement('div');
        viewerBtns.className = 'instance-viewer-col-btns';

        // Live preview toggle (Hito 2 of the web viewer work) -- explicit, per-instance, default
        // off, independent of the "expanded viewer"/fullscreen viewer (Hito 4): turning this on does
        // not turn that on, and vice versa, per the plan's own decided "native capability,
        // opt-in behavior" split.
        const previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'icon-button';
        const isOn = previewIds.has(inst.id);
        previewBtn.textContent = isOn ? '\u{1F441}\u{FE0F}' : '\u{1F441}'; // 👁️ on / 👁 off
        previewBtn.title = t(isOn ? 'instances.viewer.previewHideHint' : 'instances.viewer.previewShowHint');
        previewBtn.addEventListener('click', () => {
          if (previewIds.has(inst.id)) { previewIds.delete(inst.id); Viewer.unmountPreview(inst.id); } else { previewIds.add(inst.id); }
          savePreviewIds(previewIds);
          loadInstances({ silent: true });
        });
        viewerBtns.appendChild(previewBtn);

        // "expanded viewer" (Hitos 3+4) -- a one-shot action, not a toggle: opening it does not turn
        // the live preview above on or off, and vice versa (independent, per the plan).
        viewerBtns.appendChild(buildExpandBtn());
        const scrcpyBtn = buildScrcpyBtn();
        if (scrcpyBtn) viewerBtns.appendChild(scrcpyBtn);

        viewerCol.appendChild(viewerBtns);

        // The preview image itself, in its OWN wrap below the buttons rather than next to the
        // eye button (Viewer.mountPreview just appends an <img> into whatever container it's
        // given) -- that's what lets the column stay narrow while the preview below it is free
        // to be full-size.
        const previewWrap = document.createElement('div');
        previewWrap.className = 'viewer-preview-wrap';
        // Only a running instance has a screen to capture (1.0.0-rc.5): the toggle stays on for a
        // stopped one, and its preview comes back by itself on the first refresh after it starts.
        if (isOn && inst.status === 'running') mountPreview(previewWrap, inst.id);
        viewerCol.appendChild(previewWrap);

        tdViewer.appendChild(viewerCol);
        trPrimary.appendChild(tdViewer);
      }

      // --- Row 2: every other info chip, then every button ---
      const trSecondary = document.createElement('tr');
      trSecondary.dataset.instanceRow = inst.id;
      trSecondary.className = 'instance-row-secondary';
      const tdSecondary = document.createElement('td');
      const secondary = document.createElement('div');
      secondary.className = 'instance-secondary';

      // The information, grouped in labeled lines (1.0.0-beta.12) instead of one run of chips.
      const infoLine = (labelKey, ...nodes) => {
        const line = document.createElement('div');
        line.className = 'instance-info-line';
        const label = document.createElement('span');
        label.className = 'instance-info-label';
        label.textContent = t(labelKey);
        const values = document.createElement('div');
        values.className = 'instance-info-values';
        for (const n of nodes) if (n) values.appendChild(n);
        line.append(label, values);
        return line;
      };
      const imageChip = document.createElement('span');
      imageChip.className = 'resource-chip';
      imageChip.textContent = inst.dockerImage;
      const androidIdSpan = document.createElement('span');
      androidIdSpan.className = 'android-id-cell';
      androidIdSpan.innerHTML = inst.hasGapps ? androidIdCellHtml(inst).replace(/<br>/g, ' ') : '';
      const info = document.createElement('div');
      info.className = 'instance-info';
      info.append(
        infoLine('instances.info.system', imageChip, buildDeviceProfileChip(inst), buildPrivilegedChip(inst), buildSupportCell(inst), inst.hasGapps ? androidIdSpan : null),
        infoLine('instances.info.display', buildDisplayChip(inst), buildCodecChips(inst)),
        infoLine('instances.info.resources', buildResourcesChips(inst), buildRestartSuggestedChip(inst), buildAndroidRestartedChip(inst), buildHealthChip(inst), buildWatchdogLevelControl(inst)),
        infoLine('instances.info.network', buildNetworkChip(inst), buildWifiInternoChip(inst)),
        infoLine('instances.info.modules', buildModulesCell(inst)),
      );

      // A pending Android ID registration is a warning line of its own, above the information.
      const buttons = document.createElement('div');
      buttons.className = 'instance-alert';
      if (inst.hasGapps && inst.androidId && !inst.androidIdRegisteredAt) {
        const hoursLeft = Math.round(48 - (Date.now() - new Date(inst.createdAt).getTime()) / 3_600_000);
        const alertText = document.createElement('span');
        alertText.className = hoursLeft <= 12 ? 'fail-text' : 'warn-text';
        alertText.textContent = `⚠ ${t('instances.alert.androidId', { left: hoursLeft > 0 ? `~${hoursLeft} h` : t('instances.expired').trim() })}`;
        buttons.appendChild(alertText);
      }

      if (inst.hasGapps && inst.androidId && !inst.androidIdRegisteredAt && AuthUi.can('configure')) {
        const link = document.createElement('a');
        link.href = 'https://www.google.com/android/uncertified';
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = t('instances.register');
        link.title = t('instances.registerHint');
        link.className = 'link-btn';
        // The page of Google asks for the Android ID: it is copied in the same click that opens
        // it (the link still navigates; no preventDefault), so it only has to be pasted there.
        link.addEventListener('click', async () => {
          const ok = await copyText(inst.androidId);
          link.textContent = t(ok ? 'instances.copied' : 'instances.copyFailed');
          setTimeout(() => { link.textContent = t('instances.register'); }, 2500);
        });
        buttons.appendChild(link);
        const markBtn = document.createElement('button');
        markBtn.textContent = t('instances.markRegistered');
        markBtn.className = 'secondary';
        markBtn.addEventListener('click', async () => {
          try {
            await api(`/instances/${inst.id}/android-id/registered`, { method: 'POST' });
            await loadInstances();
          } catch (e) {
            alert(e.message);
          }
        });
        buttons.appendChild(markBtn);
      }

      if (AuthUi.can('configure')) {
        const resourcesBtn = document.createElement('button');
        resourcesBtn.type = 'button';
        resourcesBtn.className = 'secondary';
        resourcesBtn.textContent = t('instances.resources.toggle');
        resourcesBtn.title = t('instances.resources.changeHint');
        resourcesBtn.addEventListener('click', () => {
          openNoRestartId = openNoRestartId === inst.id ? null : inst.id;
          loadInstances({ silent: true });
        });
        manageItems.push(resourcesBtn);

        const configureBtn = document.createElement('button');
        configureBtn.type = 'button';
        configureBtn.className = 'secondary';
        configureBtn.textContent = t('instances.configure.toggle');
        configureBtn.title = t('instances.configure.changeHint');
        configureBtn.addEventListener('click', async () => {
          const opening = openRestartId !== inst.id;
          openRestartId = opening ? inst.id : null;
          if (opening && (userModulesCache === null || networkInterfacesCache === null)) {
            loadInstances({ silent: true }); // shows the panel's "loading" state while this resolves
            await Promise.all([loadUserModulesCache(), loadNetworkInterfacesCache()]);
          }
          loadInstances({ silent: true });
        });
        manageItems.push(configureBtn);
      }

      if (AuthUi.can('transfer-ownership')) {
        const ownersBtn = document.createElement('button');
        ownersBtn.type = 'button';
        ownersBtn.className = 'secondary';
        ownersBtn.textContent = t('instances.owners.toggle');
        ownersBtn.title = t('instances.owners.changeHint');
        ownersBtn.addEventListener('click', async () => {
          const opening = openOwnersId !== inst.id;
          openOwnersId = opening ? inst.id : null;
          if (opening && directoryCache === null) {
            loadInstances({ silent: true });
            await loadDirectoryCache();
          }
          loadInstances({ silent: true });
        });
        manageItems.push(ownersBtn);
      }

      // #50: the apps using the instance's memory (only while it runs: they are read from its processes).
      if (inst.status === 'running') {
        const appsBtn = document.createElement('button');
        appsBtn.type = 'button';
        appsBtn.className = 'secondary';
        appsBtn.textContent = t('apps.toggle');
        appsBtn.title = t('apps.toggleHint');
        appsBtn.addEventListener('click', () => AppsDialog.open(inst));
        manageItems.push(appsBtn);
      }

      // #49: this instance's crashes and unexpected closures, on the common Events page.
      const eventsBtn = document.createElement('button');
      eventsBtn.type = 'button';
      eventsBtn.className = 'secondary';
      eventsBtn.textContent = t('events.toggle');
      eventsBtn.title = t('events.toggleHint');
      eventsBtn.addEventListener('click', () => EventsPage.openFor(inst.id));
      manageItems.push(eventsBtn);

      // #34: the instance's scrcpy profile for the 📲 local launcher.
      if (AuthUi.can('configure', inst)) {
        const profileBtn = document.createElement('button');
        profileBtn.type = 'button';
        profileBtn.className = 'secondary';
        profileBtn.textContent = t('scrcpyProfile.toggle');
        profileBtn.title = t('scrcpyProfile.toggleHint');
        profileBtn.addEventListener('click', () => ScrcpyProfileDialog.open(inst, 'edit'));
        manageItems.push(profileBtn);
      }

      const storageBtn = document.createElement('button');
      storageBtn.type = 'button';
      storageBtn.className = 'secondary';
      storageBtn.textContent = t('instances.storage.toggle');
      storageBtn.title = t('instances.storage.changeHint');
      storageBtn.addEventListener('click', async () => {
        const opening = openStorageId !== inst.id;
        openStorageId = opening ? inst.id : null;
        if (opening && (!storageCache[inst.id] || backupsCache === null)) {
          loadInstances({ silent: true }); // shows the "loading" row while the fetches below run
          if (!storageCache[inst.id]) {
            try {
              storageCache[inst.id] = await api(`/instances/${inst.id}/storage`);
            } catch (e) {
              storageCache[inst.id] = { error: e.message };
            }
          }
          if (backupsCache === null) backupsCache = await api('/backups').catch(() => []);
        }
        if (opening) {
          // A backup/restore started earlier (another tab, before a reload) is picked up here.
          backupJobs[inst.id] = await api(`/instances/${inst.id}/backup-job`).catch(() => null);
          if (backupJobs[inst.id] && backupJobs[inst.id].state === 'running') followBackupJob(inst);
        }
        loadInstances({ silent: true });
      });
      manageItems.push(storageBtn);

      if ((inst.knockRequiredHosts || []).length > 0) {
        const adbAccessBtn = document.createElement('button');
        adbAccessBtn.type = 'button';
        adbAccessBtn.className = 'secondary';
        adbAccessBtn.textContent = t('instances.knock.toggle');
        adbAccessBtn.addEventListener('click', () => {
          openAdbAccessId = openAdbAccessId === inst.id ? null : inst.id;
          loadInstances({ silent: true });
        });
        manageItems.push(adbAccessBtn);
      }

      // Delete goes last in the ⚙ menu, apart from the everyday buttons.
      const deleteHolder = document.createElement('div');
      appendActionButtons(deleteHolder);
      for (const b of deleteHolder.querySelectorAll('button')) {
        if (b.textContent === t('instances.delete')) manageItems.push(b);
      }
      if (manageItems.length) {
        const menu = document.createElement('details');
        menu.className = 'dropdown action-menu';
        const summary = document.createElement('summary');
        summary.textContent = '⚙ ▾';
        summary.title = t('instances.manage');
        const panel = document.createElement('div');
        panel.className = 'dropdown-panel';
        for (const item of manageItems) {
          item.className = 'dropdown-item';
          item.addEventListener('click', () => { menu.open = false; });
          panel.appendChild(item);
        }
        menu.append(summary, panel);
        primaryActions.appendChild(menu);
      }

      if (buttons.childElementCount) secondary.appendChild(buttons);
      secondary.appendChild(info);
      tdSecondary.appendChild(secondary);
      trSecondary.appendChild(tdSecondary);

      rows.appendChild(trPrimary);
      rows.appendChild(trSecondary);
      const editRow = (tr) => { tr.dataset.editRow = inst.id; rows.appendChild(tr); };
      if (openNoRestartId === inst.id) editRow(buildResourcesEditRow(inst, instances));
      if (openRestartId === inst.id) editRow(buildRestartEditRow(inst));
      if (openOwnersId === inst.id) editRow(buildOwnersEditRow(inst, directoryCache));
      if (openStorageId === inst.id) editRow(buildStorageEditRow(inst));
      if (openAdbAccessId === inst.id) editRow(buildAdbAccessEditRow(inst));
    }
    const scrollBefore = window.scrollY; // a background refresh must never move the page
    if (isViewers) {
      // Two bands, portrait then landscape, each wrapping on its own (viewersLayout.js); every
      // preview at the same scale of its real resolution.
      const split = ViewersLayout.bands(viewerCards);
      for (const [key, band] of [['portrait', split.portrait], ['landscape', split.landscape]]) {
        if (band.length === 0) continue;
        const bandDiv = document.createElement('section');
        bandDiv.className = 'viewers-band';
        const title = document.createElement('h3');
        title.className = 'viewers-band-title';
        title.textContent = `${t(`instances.viewers.${key}`)} (${band.length})`;
        const bandCards = document.createElement('div');
        bandCards.className = 'viewers-band-cards';
        for (const vc of band) bandCards.appendChild(vc.card);
        bandDiv.append(title, bandCards);
        cards.appendChild(bandDiv);
      }
      // Sizes and previews go into the new cards BEFORE they replace the old ones (rc.2): sized
      // after, the browser laid the page out once with unsized cards -- a much shorter page -- and
      // that pulled the scroll back to the top on every 4 s refresh.
      viewerCardsDrawn = viewerCards;
      const { sizes } = viewersLayoutNow();
      for (const vc of viewerCards) {
        vc.card.style.setProperty('--pw', `${sizes[vc.id].width}px`);
        vc.card.style.setProperty('--ph', `${sizes[vc.id].height}px`);
        if (vc.viewerWrap) mountPreview(vc.viewerWrap, vc.id, sizes[vc.id].capture);
      }
      grid.replaceChildren(cards);
      // "fit" needs the grid's real width, which is 0 while it was still hidden: once more on screen.
      if (viewersFit) requestAnimationFrame(resizeViewerCaptures);
    } else if (keepEditRows) {
      // #57: an edit panel is open. Its rows (and whatever is typed in them) are left alone; only
      // the instances' own rows are swapped for the fresh ones, so states and buttons stay current.
      const fresh = new Map();
      for (const tr of rows.querySelectorAll('tr[data-instance-row]')) {
        if (!fresh.has(tr.dataset.instanceRow)) fresh.set(tr.dataset.instanceRow, []);
        fresh.get(tr.dataset.instanceRow).push(tr);
      }
      for (const [id, newRows] of fresh) {
        const oldRows = [...tbody.querySelectorAll(`tr[data-instance-row="${CSS.escape(id)}"]`)];
        if (oldRows.length !== newRows.length) continue; // appeared or vanished: the next full draw
        oldRows.forEach((tr, i) => tr.replaceWith(newRows[i]));
      }
    } else {
      tbody.replaceChildren(rows);
    }
    stoppedGrid.replaceChildren(isViewers ? stoppedCards : document.createDocumentFragment());
    stoppedGrid.hidden = !isViewers || stoppedGrid.childElementCount === 0;
    if (silent && window.scrollY !== scrollBefore) window.scrollTo({ top: scrollBefore });
    // Sweep sessions nobody asked to keep any more: every preview not mounted by this draw --
    // "viewers" mounts the running instances shown, "full" only the shown ones whose own 👁
    // toggle is on, "minimal" none. A deleted instance, one hidden by the filter, a mode switch
    // or an explicit toggle-off (that one already unmounts inline) all end up here.
    for (const id of Viewer.mountedIds()) {
      if (!keepMounted.has(id)) Viewer.unmountPreview(id);
    }
  } catch (e) {
    target.innerHTML = isViewers ? `<p>${t('common.error', { msg: e.message })}</p>` : `<tr><td>${t('common.error', { msg: e.message })}</td></tr>`;
  }
}

// #34: the scrcpy profile dialog. "edit" (⚙ menu): change and save the profile, including whether
// 📲 opens right away. "launch" (📲 on an instance in "adjust first" mode): the profile prefilled,
// changed for this one time, optionally saved, then opened in the local scrcpy.
const ScrcpyProfileDialog = (() => {
  let dialog; let form; let current = null; let mode = 'edit';
  const el = (sel) => dialog.querySelector(sel);

  function fill(p) {
    form.elements.mode.value = p.mode || 'direct';
    form.elements.maxSize.value = p.maxSize || '';
    form.elements.videoCodec.value = p.videoCodec || '';
    form.elements.bitRateMbps.value = p.bitRateKbps ? String(p.bitRateKbps / 1000) : '';
    form.elements.maxFps.value = p.maxFps || '';
    form.elements.audio.checked = p.audio !== false;
    form.elements.saveAsProfile.checked = false;
  }
  function read() {
    const num = (v) => (v === '' ? null : Number(v));
    const mbps = num(form.elements.bitRateMbps.value);
    return {
      mode: form.elements.mode.value || (current.scrcpyProfile && current.scrcpyProfile.mode) || 'direct',
      maxSize: num(form.elements.maxSize.value),
      videoCodec: form.elements.videoCodec.value || null,
      bitRateKbps: mbps === null ? null : Math.round(mbps * 1000),
      maxFps: num(form.elements.maxFps.value),
      audio: form.elements.audio.checked,
    };
  }
  function showError(msg) {
    const e = el('#scrcpy-profile-error');
    e.textContent = msg || '';
    e.hidden = !msg;
  }
  function refreshLauncherNote() {
    const note = el('#scrcpy-profile-launcher-note');
    const ignored = ScrcpyLauncher.isEnabled() && ScrcpyLauncher.profileIgnored(read());
    note.textContent = ignored ? t('scrcpyProfile.oldLauncher') : '';
    note.hidden = !ignored;
  }

  function open(inst, how) {
    if (!dialog) {
      dialog = $('#scrcpy-profile-dialog');
      form = $('#scrcpy-profile-form');
      el('#btn-scrcpy-profile-cancel').addEventListener('click', () => dialog.close());
      form.addEventListener('input', refreshLauncherNote);
      form.addEventListener('submit', onSubmit);
    }
    current = inst;
    mode = how;
    el('#scrcpy-profile-title').textContent = t(how === 'launch' ? 'scrcpyProfile.titleLaunch' : 'scrcpyProfile.titleEdit', { name: inst.name });
    el('#scrcpy-profile-mode').hidden = how === 'launch';
    el('#scrcpy-profile-save-wrap').hidden = how !== 'launch' || !AuthUi.can('configure', inst);
    el('#btn-scrcpy-profile-ok').textContent = t(how === 'launch' ? 'scrcpyProfile.open' : 'common.save');
    fill(inst.scrcpyProfile || {});
    showError('');
    refreshLauncherNote();
    dialog.showModal();
  }

  async function onSubmit(ev) {
    ev.preventDefault();
    const profile = read();
    const save = mode === 'edit' || form.elements.saveAsProfile.checked;
    if (save) {
      try {
        const saved = await api(`/instances/${current.id}/scrcpy-profile`, { method: 'PUT', body: JSON.stringify(profile) });
        current.scrcpyProfile = saved;
      } catch (e) {
        showError(e.message);
        return;
      }
    }
    dialog.close();
    if (mode === 'launch') ScrcpyLauncher.open(current, profile);
    if (save) loadInstances({ silent: true });
  }

  return { open };
})();

// #49: crashes and unexpected app closures of every instance (backend lib/appEvents.js), on one page with
// filters. An instance's menu opens it already filtered to that instance.
const EventsPage = (() => {
  let wired = false;
  let instancesCache = [];
  const TYPE_ORDER = ['crash', 'crash-native', 'anr', 'low-memory', 'killed', 'android-restart'];

  function wire() {
    if (wired) return;
    wired = true;
    const box = $('#events-types');
    for (const type of TYPE_ORDER) {
      const l = document.createElement('label');
      l.className = 'checkbox';
      l.innerHTML = `<input type="checkbox" value="${type}" checked /> <span>${t(`events.type.${type}`)}</span>`;
      box.appendChild(l);
    }
    for (const id of ['#events-instance', '#events-period', '#events-user-only', '#events-in-use-only']) $(id).addEventListener('change', load);
    box.addEventListener('change', load);
    let debounce = null;
    $('#events-app').addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(load, 300); });
    $('#btn-events-refresh').addEventListener('click', load);
  }

  async function fillInstances(selected) {
    instancesCache = await api('/instances').catch(() => instancesCache);
    const sel = $('#events-instance');
    const keep = selected !== undefined ? selected : sel.value;
    sel.replaceChildren();
    const all = document.createElement('option');
    all.value = '';
    all.textContent = t('events.allInstances');
    sel.appendChild(all);
    for (const i of [...instancesCache].sort((a, b) => a.name.localeCompare(b.name))) {
      const o = document.createElement('option');
      o.value = i.id;
      o.textContent = i.name;
      sel.appendChild(o);
    }
    sel.value = keep || '';
  }

  function query() {
    const q = new URLSearchParams();
    if ($('#events-instance').value) q.set('instance', $('#events-instance').value);
    const period = Number($('#events-period').value);
    if (period) q.set('since', String(Date.now() - period));
    const app = $('#events-app').value.trim();
    if (app) q.set('app', app);
    const types = $$('#events-types input:checked').map((c) => c.value);
    if (types.length < TYPE_ORDER.length) q.set('types', types.join(',') || 'none');
    if ($('#events-user-only').checked) q.set('userOnly', '1');
    if ($('#events-in-use-only').checked) q.set('inUseOnly', '1');
    return q.toString();
  }

  function downloadLinks(e) {
    const links = [];
    if (e.hasText) links.push([`/api/events/${e.instanceId}/${e.id}/text`, t('events.download.text')]);
    if (e.type === 'android-restart') {
      const stamp = e.id.replace(/^restart-/, '');
      for (const f of e.files || []) links.push([`/api/events/${e.instanceId}/restart/${stamp}/${encodeURIComponent(f)}`, f]);
    }
    return links;
  }

  function render(events) {
    $('#events-summary').textContent = events.length ? t('events.summary', { n: events.length }) : t('events.none');
    const tbody = $('#events-table tbody');
    tbody.replaceChildren();
    for (const e of events) {
      const tr = document.createElement('tr');
      tr.className = `events-row events-${e.type}${e.was === 'foreground' ? ' events-on-screen' : ''}`;
      const cell = (text, title) => { const td = document.createElement('td'); td.textContent = text; if (title) td.title = title; return td; };
      const when = new Date(e.at);
      tr.appendChild(cell(when.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }), when.toISOString()));
      tr.appendChild(cell(e.instanceName));
      tr.appendChild(cell(e.app, e.process !== e.app ? e.process : ''));
      tr.appendChild(cell(t(`events.type.${e.type}`)));
      tr.appendChild(cell(t(`events.was.${e.was}`)));
      const detail = [t(`events.explain.${e.type}`, { was: t(`events.was.${e.was}`) })];
      if (e.memoryMb) detail.push(t('events.memoryAt', { mb: e.memoryMb }));
      tr.appendChild(cell(detail.join(' '), [e.reason, e.description].filter(Boolean).join(' — ')));
      const dl = document.createElement('td');
      for (const [href, label] of downloadLinks(e)) {
        const a = document.createElement('a');
        a.href = href;
        a.textContent = label;
        a.className = 'events-download';
        dl.appendChild(a);
      }
      tr.appendChild(dl);
      tbody.appendChild(tr);
    }
  }

  async function load() {
    wire();
    if (!instancesCache.length) await fillInstances();
    try {
      const r = await api(`/events?${query()}`);
      render(r.events);
    } catch (err) {
      $('#events-summary').textContent = err.message;
    }
  }

  async function openFor(instanceId) {
    wire();
    await fillInstances(instanceId);
    switchTab('events');
  }

  return { load, openFor };
})();

// #50: the apps using an instance's memory (backend lib/appMemory.js reads them from the host, never with
// `dumpsys meminfo`), closing one, whether it may run in the background, and how many cached apps Android
// keeps. Refreshed every few seconds while it is open.
const AppsDialog = (() => {
  let dialog; let current = null; let timer = null; let busy = false;
  const el = (sel) => dialog.querySelector(sel);
  const CACHED_CHOICES = [null, 4, 8, 16, 24, 32, 48];

  function showError(msg) {
    const e = el('#apps-error');
    e.textContent = msg || '';
    e.hidden = !msg;
  }

  function render(data) {
    const m = data.memory || {};
    el('#apps-summary').textContent = m.limitMb
      ? t('apps.summary', { used: m.usedMb, limit: m.limitMb, n: data.apps.length })
      : t('apps.summaryNoLimit', { used: m.usedMb, n: data.apps.length });
    const canStop = AuthUi.can('start-stop', current);
    const canConfigure = AuthUi.can('configure', current);
    const tbody = el('#apps-table tbody');
    tbody.replaceChildren();
    for (const a of data.apps) {
      const tr = document.createElement('tr');
      const name = document.createElement('td');
      name.textContent = a.package;
      name.title = a.processes.map((p) => `${p.name} — ${p.pssMb} MB, ${t(`apps.state.${p.state}`)}`).join('\n');
      if (!a.userApp) name.classList.add('apps-system');
      const mem = document.createElement('td');
      mem.textContent = `${a.pssMb} MB`;
      const state = document.createElement('td');
      state.textContent = t(`apps.state.${a.state}`);
      state.className = `apps-state apps-state-${a.state}`;
      const bg = document.createElement('td');
      const act = document.createElement('td');
      if (a.userApp) {
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = a.backgroundAllowed;
        chk.disabled = !canConfigure;
        chk.title = t('apps.backgroundHint');
        chk.addEventListener('change', () => act_(`/instances/${current.id}/apps/${encodeURIComponent(a.package)}/background`,
          { allowed: chk.checked }));
        bg.appendChild(chk);
        if (canStop && a.state !== 'foreground') {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'secondary';
          btn.textContent = t('apps.close');
          btn.title = t('apps.closeHint');
          btn.addEventListener('click', () => act_(`/instances/${current.id}/apps/${encodeURIComponent(a.package)}/stop`));
          act.appendChild(btn);
        }
      } else {
        bg.textContent = '—';
        bg.title = t('apps.systemHint');
      }
      tr.append(name, mem, state, bg, act);
      tbody.appendChild(tr);
    }
    const sel = el('#apps-cached');
    if (document.activeElement !== sel) sel.value = data.maxCachedApps === null ? '' : String(data.maxCachedApps);
    sel.disabled = !canConfigure;
    // The choices are the apps the user installed, plus the one already chosen even if it is not loaded now.
    const ded = el('#apps-dedicated');
    if (document.activeElement !== ded) {
      const userApps = data.apps.filter((a) => a.userApp).map((a) => a.package);
      if (data.dedicatedApp && !userApps.includes(data.dedicatedApp)) userApps.push(data.dedicatedApp);
      ded.replaceChildren();
      const none = document.createElement('option');
      none.value = '';
      none.textContent = t('apps.dedicatedNone');
      ded.appendChild(none);
      for (const p of userApps.sort()) {
        const o = document.createElement('option');
        o.value = p;
        o.textContent = p;
        ded.appendChild(o);
      }
      ded.value = data.dedicatedApp || '';
    }
    ded.disabled = !canConfigure;
  }

  async function refresh() {
    if (!current || busy) return;
    try {
      render(await api(`/instances/${current.id}/apps`));
      showError('');
    } catch (e) {
      showError(e.message);
    }
  }

  async function act_(path, body) {
    busy = true;
    try {
      await api(path, { method: 'POST', body: JSON.stringify(body || {}) });
      showError('');
    } catch (e) {
      showError(e.message);
    } finally {
      busy = false;
    }
    refresh();
  }

  function open(inst) {
    if (!dialog) {
      dialog = $('#apps-dialog');
      el('#btn-apps-close').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => { clearInterval(timer); timer = null; current = null; });
      const sel = el('#apps-cached');
      for (const n of CACHED_CHOICES) {
        const o = document.createElement('option');
        o.value = n === null ? '' : String(n);
        o.textContent = n === null ? t('apps.cachedAndroid') : String(n);
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => act_(`/instances/${current.id}/apps/cached-limit`,
        { maxCachedApps: sel.value === '' ? null : Number(sel.value) }));
      const ded = el('#apps-dedicated');
      ded.addEventListener('change', () => act_(`/instances/${current.id}/apps/dedicated`,
        { package: ded.value === '' ? null : ded.value }));
    }
    current = inst;
    el('#apps-title').textContent = t('apps.title', { name: inst.name });
    el('#apps-summary').textContent = t('apps.loading');
    el('#apps-table tbody').replaceChildren();
    showError('');
    dialog.showModal();
    refresh();
    timer = setInterval(refresh, 5000);
  }

  return { open };
})();

function moduleStatusBadge(m) {
  if (m.accepted) return `<span class="status-dot ok"></span> ${t('modules.accepted', { v: m.acceptedVersion })}`;
  if (m.acceptedVersion) return `<span class="status-dot warn"></span> ${t('modules.oldAccepted', { old: m.acceptedVersion, cur: m.version })}`;
  return `<span class="status-dot warn"></span> ${t('modules.pending')}`;
}

// Same 3 states moduleStatusBadge renders, ranked worst-first -- never accepted (nothing decided
// yet) ranks above accepted-but-outdated (something to re-review), which ranks above accepted
// (nothing to do). Same idea as DOCTOR_STATUS_ORDER below, just derived from two booleans
// instead of read off an explicit backend `status` field.
function moduleStatusRank(m) {
  if (m.accepted) return 2;
  if (m.acceptedVersion) return 1;
  return 0;
}

// Shared renderer for both the Modules tab and the User modules tab -- same card shape (status
// badge, description, what it touches, accept/revoke), the only difference between the two tabs
// is WHICH modules get fetched/filtered before calling this (see loadModules/loadUserModulesTab).
function renderModuleCards(list, modules, { onChange }) {
  list.innerHTML = '';
  // Worst first (16/11/2026, same ask and the same pattern as loadDoctor's own sort) -- modules
  // needing a decision should never be buried below a page of already-accepted ones. Stable sort
  // (spec-guaranteed since ES2019), so modules tied on status keep the backend's own order among
  // themselves instead of reshuffling for no reason.
  const sorted = modules.slice().sort((a, b) => moduleStatusRank(a) - moduleStatusRank(b));
  for (const m of sorted) {
    const li = document.createElement('li');
    li.className = 'doctor-item';
    const tipo = m.esTerceroNoLibre ? t('modules.thirdParty') : t('modules.own');
    li.innerHTML = `
      <div class="label">${moduleStatusBadge(m)} — <strong>${loc(m, 'nombre')}</strong> <span class="muted">(${tipo}, v${m.version})</span></div>
      <p class="detail">${loc(m, 'descripcion')}</p>
      <p class="detail muted">${t('modules.compatible', { android: m.compatibleCon.androidVersion.join('/'), gpu: m.compatibleCon.gpuMode.join('/') })}</p>
      <ul>${loc(m, 'queToca').map((item) => `<li>${item}</li>`).join('')}</ul>
    `;
    // Accepting from here is the same contract flow the reactive 428 path already uses
    // (Contracts.ensureAccepted) -- this just lets it be done ahead of time instead of only
    // at the moment something needs it.
    if (!m.accepted) {
      const btn = document.createElement('button');
      btn.textContent = t('contract.accept');
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await Contracts.ensureAccepted([m]);
        } catch (e) {
          alert(e.message);
        } finally {
          await onChange();
        }
      });
      li.appendChild(btn);
    } else {
      // Deliberate stub, not a real feature yet (22/10/2026): whether revoking should even be
      // possible is an open question (an instance already using the module keeps running on
      // what it has -- does revoking block its NEXT start/restart? does it force-stop it?),
      // not decided. This button exists on purpose so the gap stays visible in the UI instead
      // of silently missing, until that design question gets resolved.
      const btn = document.createElement('button');
      btn.className = 'secondary';
      btn.textContent = t('modules.revoke');
      btn.addEventListener('click', () => alert(t('modules.revokeNotImplemented')));
      li.appendChild(btn);
    }
    list.appendChild(li);
  }
}

const isUserModule = (m) => Array.isArray(m.etapa) && m.etapa.includes(7);

// The generic per-instance capabilities (gapps/hwenc/arm/etc.) -- user modules (stage 7, CIFI
// today) are excluded here and shown in their own tab instead (loadUserModulesTab), not
// duplicated in both -- explicit feedback from the user, 22/10/2026.
async function loadModules() {
  const list = $('#modules-list');
  list.innerHTML = `<li>${t('common.loading')}</li>`;
  try {
    const modules = (await api('/modules')).filter((m) => !isUserModule(m));
    renderModuleCards(list, modules, { onChange: loadModules });
  } catch (e) {
    list.innerHTML = `<li>${t('common.error', { msg: e.message })}</li>`;
  }
}

// Per-game/situation automations (stage 7) -- a different category from the generic
// capabilities above: they don't apply to "any instance", they automate ONE specific thing.
async function loadUserModulesTab() {
  const list = $('#user-modules-tab-list');
  list.innerHTML = `<li>${t('common.loading')}</li>`;
  try {
    const modules = (await api('/modules')).filter(isUserModule);
    if (modules.length === 0) {
      list.innerHTML = `<li class="muted">${t('new.noUserModules')}</li>`;
      return;
    }
    renderModuleCards(list, modules, { onChange: loadUserModulesTab });
  } catch (e) {
    list.innerHTML = `<li>${t('common.error', { msg: e.message })}</li>`;
  }
}

// The heuristic in backend/src/lib/networkInterfaceFilter.js decides a sane default (hide
// docker0/br-*/veth*/CNI noise, show everything else) -- this panel is only for the exceptions:
// an admin forcing one it hid back into view, or hiding one it let through. Each checkbox
// remembers the heuristic's own verdict in a data attribute, so the submit handler below only
// has to send what actually *differs* from it, not a full replacement (see there for why).
function renderNetIfacesSettings(ifaces) {
  const list = $('#settings-net-ifaces-list');
  list.innerHTML = '';
  if (ifaces.length === 0) {
    list.innerHTML = `<li class="muted">${t('settings.netIfaces.none')}</li>`;
    return;
  }
  for (const i of ifaces) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'contract-checkbox';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = i.visible;
    chk.dataset.iface = i.iface;
    chk.dataset.heuristicVisible = String(i.heuristicVisible);
    label.appendChild(chk);
    label.appendChild(document.createTextNode(` ${i.iface} (${i.addresses.join(', ')})`));
    if (!i.heuristicVisible) {
      const badge = document.createElement('span');
      badge.className = 'muted';
      badge.textContent = ` ${t('settings.netIfaces.hiddenByDefault')}`;
      label.appendChild(badge);
    }
    li.appendChild(label);
    list.appendChild(li);
  }
}

// #71 piece 3 -- the DECLARED interface menu (settings.declaredInterfaces). On a bridge-network
// (unprivileged) forge os.networkInterfaces() sees only the container's own lo/eth0, so the host
// IPs the UI/ADB may use have to be typed in here; GET /network/interfaces then serves THIS list
// (routes/network.js), which is also what the "App network" picker below then offers. Each row is
// an {address,label}: address is an IP (the backend validates it with the same shape as
// appBindHosts), label is a cosmetic name. An empty list is sent as null ("not declared") -> fall
// back to env / discovery (see lib/declaredInterfaces.js precedence).
function addDeclaredIfaceRow(address = '', label = '') {
  const list = $('#settings-declared-ifaces-list');
  const li = document.createElement('li');
  li.className = 'declared-iface-row';
  li.style.display = 'flex';
  li.style.gap = '0.5rem';
  li.style.alignItems = 'center';
  const addr = document.createElement('input');
  addr.type = 'text';
  addr.className = 'declared-iface-address';
  addr.placeholder = t('settings.declaredIfaces.addressPlaceholder');
  addr.value = address;
  addr.style.flex = '1';
  const lbl = document.createElement('input');
  lbl.type = 'text';
  lbl.className = 'declared-iface-label';
  lbl.placeholder = t('settings.declaredIfaces.labelPlaceholder');
  lbl.value = label;
  lbl.style.flex = '1';
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'secondary';
  rm.textContent = t('settings.declaredIfaces.remove');
  rm.addEventListener('click', () => { li.remove(); });
  li.append(addr, lbl, rm);
  list.appendChild(li);
  return li;
}

function renderDeclaredIfaces(declared) {
  const list = $('#settings-declared-ifaces-list');
  list.innerHTML = '';
  for (const e of declared) addDeclaredIfaceRow(e.address, e.label || '');
}

// Collected on save: rows with a non-empty address -> [{address,label}], or null when none
// (clears the override back to env/discovery). The backend validates the addresses, so a bad one
// comes back as a 400 the submit handler alerts.
function collectDeclaredIfaces() {
  const out = [];
  for (const li of $$('#settings-declared-ifaces-list .declared-iface-row')) {
    const address = li.querySelector('.declared-iface-address').value.trim();
    const label = li.querySelector('.declared-iface-label').value.trim();
    if (address) out.push({ address, label });
  }
  return out.length ? out : null;
}

{
  const addBtn = $('#settings-declared-ifaces-add');
  if (addBtn) addBtn.addEventListener('click', () => addDeclaredIfaceRow());
}

// #71 piece 4: apply appBindHosts on a bridge forge by recreating the container (the explicit
// trigger the admin chose over auto-on-save). The forge restarts and this very connection drops;
// the note tells the admin to reload if it does not come back on its own.
{
  const btn = $('#settings-app-republish-btn');
  if (btn) btn.addEventListener('click', async () => {
    if (!confirm(t('settings.appRepublish.confirm'))) return;
    const note = $('#settings-app-republish-note');
    btn.disabled = true;
    note.textContent = '';
    try {
      await api('/settings/republish', { method: 'POST' });
      note.textContent = t('settings.appRepublish.started');
      setRepublishPending(false); // applied now -- clear the "pending apply" flag
      // Leave the button disabled: the container is recreating and this page is about to lose its
      // connection anyway; a reload (on whatever address still answers) brings it back enabled.
    } catch (e) {
      note.textContent = t('settings.appRepublish.failed', { msg: e.message });
      btn.disabled = false;
    }
  });
}

// This app's OWN listen addresses, not any instance's -- a checklist, same shape and same
// already-filtered interface list (networkInterfacesCache, via loadNetworkInterfacesCache,
// reused not re-fetched) as the per-instance Network picker above, not the unfiltered
// /interfaces/all list the OTHER fieldset on this page uses (that one is for correcting the
// filter itself; this one should only ever offer what the filter already lets through).
// 127.0.0.1 is pinned: unlike an instance, this app always listens on it with no way to opt out
// (server.js), so unlike the instance picker's localhost checkbox, this one is checked+disabled.
function updateAppBindHostWarn() {
  const warn = $('#settings-app-bind-host-warn');
  const exposed = $$('#settings-app-bind-hosts-list input[type="checkbox"]')
    .some((chk) => chk.checked && chk.dataset.address !== '127.0.0.1');
  if (!exposed) { warn.hidden = true; return; }
  warn.hidden = false;
  // "none" mode has no login at all -- exposing the APP ITSELF (not just one instance) beyond
  // localhost with no auth behind it means anyone who can reach it can create/delete/operate
  // every instance and, in "local"/"oidc" mode, read the Users panel too.
  warn.textContent = AuthUi.authMode() === 'none'
    ? t('settings.appBindHost.warnExposedNoAuth')
    : t('settings.appBindHost.warnExposed');
}

// #71 piece 4: 'docker' (bridge) vs 'direct' (host-net), from GET /settings. Decides whether the
// "all interfaces" option is offered and whether appBindHosts needs the explicit republish button.
let appPublishMode = 'direct';

// #71 piece 4: on a bridge forge, appBindHosts changes only take effect on the explicit republish,
// not on save -- so a saved-but-unapplied change otherwise reads as live (the "Saved." confirmation
// looks like "done"). The moment a bind-host checkbox changes in that mode, mark the republish
// button "pending apply": show the warning line and make the button prominent (drop .secondary, so
// it is filled instead of transparent). Cleared on a fresh load (server state is already live) and
// once a republish has been started.
function setRepublishPending(on) {
  const pend = $('#settings-app-republish-pending');
  if (pend) pend.hidden = !on;
  const btn = $('#settings-app-republish-btn');
  if (btn) btn.classList.toggle('secondary', !on);
}

function renderAppBindHostsList(currentHosts, ifaces, publishMode) {
  const list = $('#settings-app-bind-hosts-list');
  list.innerHTML = '';
  const addRow = (address, labelText, { pinned = false } = {}) => {
    const li = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'contract-checkbox';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.dataset.address = address;
    chk.checked = pinned || currentHosts.includes(address);
    chk.disabled = pinned;
    label.appendChild(chk);
    label.appendChild(document.createTextNode(` ${labelText}`));
    li.appendChild(label);
    list.appendChild(li);
    return chk;
  };
  addRow('127.0.0.1', t('instances.network.localhost'), { pinned: true });
  const addrChecks = [];
  for (const i of ifaces) {
    if (i.address === '127.0.0.1' || i.internal) continue;
    addrChecks.push(addRow(i.address, `${i.iface} (${i.address})`));
  }
  // #71 piece 4: "all interfaces" (0.0.0.0) is not offered on a bridge forge -- there host exposure
  // is Docker port-publishing of concrete IPs, and 0.0.0.0 would collide with the pinned loopback
  // publish (the helper's republish refuses it). Expose concrete declared interfaces instead.
  const allIfacesChk = publishMode === 'docker' ? null : addRow('0.0.0.0', t('instances.network.allInterfaces'));
  const updateExclusivity = () => {
    for (const chk of addrChecks) {
      chk.disabled = allIfacesChk ? allIfacesChk.checked : false;
      if (allIfacesChk && allIfacesChk.checked) chk.checked = false;
    }
    updateAppBindHostWarn();
  };
  for (const chk of [...addrChecks, ...(allIfacesChk ? [allIfacesChk] : [])]) chk.addEventListener('change', updateExclusivity);
  // #71 piece 4: in bridge mode, any real change to the exposed addresses needs the explicit
  // republish to take effect -- flag it. (Only user 'change' events fire this, not the init below.)
  if (publishMode === 'docker') {
    for (const chk of [...addrChecks, ...(allIfacesChk ? [allIfacesChk] : [])]) {
      chk.addEventListener('change', () => setRepublishPending(true));
    }
  }
  updateExclusivity();
}

// Shared hwenc daemon: state line + manual restart (1.0.0-beta.4). Admin only on the backend; a
// non-admin just gets the 403 and the row stays hidden.
function formatDuration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
}

async function loadHwencDaemonStatus() {
  const row = $('.hwenc-daemon-row');
  const line = $('#settings-hwenc-daemon-status');
  const btn = $('#settings-hwenc-daemon-restart');
  try {
    const st = await api('/settings/hwenc-daemon');
    row.hidden = false;
    if (st.adopted) {
      line.textContent = t('settings.hwencDaemon.adopted', { socket: st.socketPath });
      btn.disabled = true;
    } else if (!st.running) {
      line.textContent = t('settings.hwencDaemon.notRunning');
      btn.disabled = false;
    } else {
      line.textContent = t('settings.hwencDaemon.running', {
        uptime: st.startedAt ? formatDuration(Date.now() - new Date(st.startedAt).getTime()) : '?',
        rss: st.rssKb != null ? `${Math.round(st.rssKb / 1024)} MB` : '?',
      });
      btn.disabled = false;
    }
  } catch (e) {
    row.hidden = true;
  }
}

$('#settings-hwenc-daemon-restart').addEventListener('click', async () => {
  if (!confirm(t('settings.hwencDaemon.confirm'))) return;
  const btn = $('#settings-hwenc-daemon-restart');
  btn.disabled = true;
  $('#settings-hwenc-daemon-status').textContent = t('settings.hwencDaemon.restarting');
  try {
    await api('/settings/hwenc-daemon/restart', { method: 'POST' });
  } catch (e) {
    alert(e.message);
  }
  loadHwencDaemonStatus();
});

// #33: update, rebuild or recreate this forge from its own UI (backend lib/selfUpdate.js). While a run
// is going on the forge goes away and comes back; this keeps asking until it answers again with the
// result, then offers to reload the page (the new version's frontend).
let selfUpdateLatest = null;
let selfUpdatePoll = null;
async function loadSelfUpdate() {
  const where = $('#self-update-where');
  const state = $('#self-update-state');
  const panel = $('#self-update-panel');
  let o;
  try {
    o = await api('/self-update');
  } catch (e) {
    if (selfUpdatePoll) { state.textContent = t('selfUpdate.waiting'); return; } // the forge is restarting
    state.textContent = t('common.error', { msg: e.message });
    return;
  }
  panel.hidden = false;
  const buttons = ['#btn-self-update-check', '#btn-self-update-update', '#btn-self-update-rebuild', '#btn-self-update-recreate'];
  if (!o.available) {
    where.textContent = o.reason;
    buttons.forEach((b) => { $(b).disabled = true; });
    return;
  }
  const c = o.checkout || {};
  where.textContent = c.tag
    ? t('selfUpdate.whereTag', { dir: o.workingDir, tag: c.tag })
    : t('selfUpdate.whereBranch', { dir: o.workingDir, branch: c.branch || c.head || '?' });
  if (c.dirty) where.textContent += ` ${t('selfUpdate.localChanges', { files: c.dirty.trim() })}`;
  if (o.statusError) where.textContent = t('common.error', { msg: o.statusError });

  if (o.running) {
    state.textContent = t('selfUpdate.running', { action: o.pending ? o.pending.action : '' });
  } else if (o.last) {
    const when = new Date(o.last.finishedAt).toLocaleString();
    state.textContent = t(`selfUpdate.last.${o.last.status}`, { action: o.last.action, when, message: o.last.message });
  } else {
    state.textContent = '';
  }
  $('#self-update-log-wrap').hidden = !(o.last && o.last.log);
  $('#self-update-log').textContent = (o.last && o.last.log) || '';
  buttons.forEach((b) => { $(b).disabled = o.running; });

  const upd = $('#btn-self-update-update');
  upd.hidden = !(o.actions.update && selfUpdateLatest);
  if (selfUpdateLatest) upd.textContent = t('selfUpdate.update', { tag: selfUpdateLatest });
  $('#btn-self-update-check').hidden = !o.actions.update;
  panel.dataset.openSessions = (o.openSessions || []).join(', ');

  if (o.running && !selfUpdatePoll) {
    selfUpdatePoll = setInterval(async () => {
      if (currentTab !== 'settings') return;
      await loadSelfUpdate();
    }, 5000);
  } else if (!o.running && selfUpdatePoll) {
    clearInterval(selfUpdatePoll);
    selfUpdatePoll = null;
    if (confirm(t('selfUpdate.reloadAsk'))) location.reload();
  }
}

async function startSelfUpdate(action, tag) {
  const sessions = $('#self-update-panel').dataset.openSessions;
  const msg = [t(`selfUpdate.confirm.${action}`, { tag }), t('selfUpdate.confirm.instances')];
  if (sessions) msg.push(t('selfUpdate.confirm.sessions', { names: sessions }));
  if (!confirm(msg.join('\n\n'))) return;
  try {
    await api('/self-update', { method: 'POST', body: JSON.stringify({ action, tag }) });
  } catch (e) {
    alert(e.message);
    return;
  }
  $('#self-update-state').textContent = t('selfUpdate.running', { action });
  if (!selfUpdatePoll) selfUpdatePoll = setInterval(() => { if (currentTab === 'settings') loadSelfUpdate(); }, 5000);
}

$('#btn-self-update-check').addEventListener('click', async () => {
  const b = $('#btn-self-update-check');
  b.disabled = true;
  try {
    const r = await api('/version/check', { method: 'POST' });
    selfUpdateLatest = r.newer ? `v${String(r.latest).replace(/^v/, '')}` : null;
    if (!r.newer) $('#self-update-state').textContent = t('version.upToDate', { version: r.installed });
  } catch (e) {
    $('#self-update-state').textContent = t('version.error', { error: e.message });
  }
  b.disabled = false;
  loadSelfUpdate();
});
$('#btn-self-update-update').addEventListener('click', () => startSelfUpdate('update', selfUpdateLatest));
$('#btn-self-update-rebuild').addEventListener('click', () => startSelfUpdate('rebuild'));
$('#btn-self-update-recreate').addEventListener('click', () => startSelfUpdate('recreate'));

// #72: the backup folder is chosen from an allowlist (settings.backupDirOptions), never typed.
// A stored value no longer on the list falls back to the first option (the forge-owned default),
// mirroring the server's effectiveBackupDir.
function fillBackupDirSelect(settings) {
  const sel = $('#settings-backup-dir');
  if (!sel) return;
  const opts = (settings.backupDirOptions && settings.backupDirOptions.length) ? settings.backupDirOptions : [settings.backupDir];
  sel.innerHTML = '';
  for (const d of opts) {
    const o = document.createElement('option');
    o.value = d; o.textContent = d;
    sel.appendChild(o);
  }
  sel.value = settings.backupDir;
  if (!sel.value && sel.options.length) sel.selectedIndex = 0;
}

async function loadSettings() {
  loadSelfUpdate(); // #33
  try {
    const settings = await api('/settings');
    fillBackupDirSelect(settings);
    $('#settings-backup-keep').value = settings.backupKeepPerInstance || 0;
    $('#settings-video-memory').value = settings.videoSessionMemoryMb ?? 384;
    renderDeclaredIfaces(settings.declaredInterfaces || []);
    // #71 piece 4: on a bridge forge, appBindHosts is applied by recreating the container (an
    // explicit button), not on save -- show that block and hide the "applies on save" hint.
    appPublishMode = settings.publishMode || 'direct';
    $('#settings-app-republish').hidden = appPublishMode !== 'docker';
    $('#settings-app-bind-restart-hint').hidden = appPublishMode === 'docker';
    renderNetIfacesSettings(await api('/network/interfaces/all'));
    renderAppBindHostsList(settings.appBindHosts || [], await loadNetworkInterfacesCache(), appPublishMode);
    setRepublishPending(false); // a fresh load reflects the live (already-applied) server state
    // Operator quotas (docs/ROADMAP.md Phase 7, 25/10/2026) only mean anything once there is
    // more than one person -- in "none" mode the only user is the always-admin bypass, which
    // never counts against any quota (src/lib/quotas.js), so the fieldset stays hidden there.
    const poolFieldset = $('#settings-operator-pool-fieldset');
    poolFieldset.hidden = AuthUi.authMode() === 'none';
    $('#settings-pool-max-vcpus').value = settings.operatorPoolMaxVcpus || '';
    $('#settings-pool-max-memory-mb').value = settings.operatorPoolMaxMemoryMb || '';
    $('#settings-encode-backend').value = settings.encodeBackend || '';
    // #70 forge-wide default sandbox: true/false/null -> unprivileged/privileged/automatic(env).
    $('#settings-default-unprivileged').value = settings.defaultUnprivileged === true ? 'unprivileged'
      : settings.defaultUnprivileged === false ? 'privileged' : '';
    renderForgeMode(settings);
    // #71 ADB knock provider: null -> '' (automatic/env); else the chosen word.
    $('#settings-knock-provider').value = settings.knockProvider || '';
    $('#settings-adb-port-start').value = settings.adbPortStart || '';
    $('#settings-adb-host').value = settings.adbHost || '';
    $('#settings-adb-port-end').value = settings.adbPortEnd || '';
    loadHwencDaemonStatus();
  } catch (e) {
    alert(e.message);
  }
}

// #71 / forge-mode: show the forge's security posture (walled = unprivileged-only, behind the
// filtering proxy; or direct = privileged allowed). When walled, the per-instance default is forced
// unprivileged, so the dropdown is locked. The mode is DERIVED from the deployment (forgeMode.js),
// so there is no toggle here -- switching is an operator action on the host (the Switch button shows
// the command), never something the forge does to itself (that is what keeps the wall a wall).
function renderForgeMode(settings) {
  const walled = !!(settings.forgeMode && settings.forgeMode.walled);
  const cur = $('#settings-forge-mode-current');
  cur.innerHTML = `<strong>${t(walled ? 'settings.forgeMode.walled' : 'settings.forgeMode.direct')}</strong>`;
  $('#settings-forge-mode-switch-cmd').textContent = walled
    ? t('settings.forgeMode.cmdToPrivileged')
    : t('settings.forgeMode.cmdToWalled');
  // Lock the per-instance default when walled -- it is forced unprivileged either way.
  const sel = $('#settings-default-unprivileged');
  sel.disabled = walled;
  if (walled) sel.value = 'unprivileged';
}

$('#settings-forge-mode-switch').addEventListener('click', () => {
  const help = $('#settings-forge-mode-switch-help');
  help.hidden = !help.hidden;
});
$('#settings-forge-mode-recreate').addEventListener('click', async () => {
  const btn = $('#settings-forge-mode-recreate');
  const out = $('#settings-forge-mode-recreate-result');
  if (!confirm(t('settings.forgeMode.recreateConfirm'))) return;
  btn.disabled = true;
  out.hidden = false;
  out.textContent = t('settings.forgeMode.recreating');
  try {
    const r = await api('/instances/apply-forge-mode', { method: 'POST' });
    out.textContent = t('settings.forgeMode.recreateDone', {
      recreated: r.recreated.length, skipped: r.skipped.length, failed: r.failed.length,
    });
    loadInstances({ silent: true });
  } catch (e) {
    out.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

// Both fields checked together regardless of which one the admin just edited -- unlike a
// single-port check (wireLivePortCheck above), a range is only meaningful as a pair. The
// 1-65535/start<=end shape check is the same one routes/settings.js's PUT also enforces, done
// here first only so a nonsense range never even reaches the host port lookup.
async function checkAdbPortRangeLive() {
  const warnEl = $('#settings-adb-port-range-warn');
  const start = Number($('#settings-adb-port-start').value || 5555);
  const end = Number($('#settings-adb-port-end').value || 5595);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
    warnEl.hidden = false;
    warnEl.textContent = t('settings.adbPortRange.invalidRange');
    return;
  }
  try {
    const { taken } = await api(`/settings/adb-port-range-check?start=${start}&end=${end}`);
    if (taken.length === 0) { warnEl.hidden = true; warnEl.textContent = ''; return; }
    warnEl.hidden = false;
    warnEl.textContent = t('settings.adbPortRange.taken', { ports: taken.join(', ') });
  } catch (e) {
    warnEl.hidden = true; // a check that itself failed should never block saving
  }
}
{
  let rangeCheckTimer = null;
  const scheduleRangeCheck = () => { clearTimeout(rangeCheckTimer); rangeCheckTimer = setTimeout(checkAdbPortRangeLive, 400); };
  $('#settings-adb-port-start').addEventListener('input', scheduleRangeCheck);
  $('#settings-adb-port-end').addEventListener('input', scheduleRangeCheck);
  $('#settings-adb-port-start').addEventListener('blur', checkAdbPortRangeLive);
  $('#settings-adb-port-end').addEventListener('blur', checkAdbPortRangeLive);
}

$('#settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const saved = $('#settings-saved');
  saved.hidden = true;
  try {
    const backupDir = $('#settings-backup-dir').value;
    // Based on the CURRENT stored overrides, not a blank object -- this panel only ever
    // renders the interfaces that exist on the host right now, so an interface that is
    // temporarily absent (e.g. a VPN that is down) would otherwise silently lose its stored
    // override just because it had no checkbox to carry it forward this time.
    const current = await api('/settings');
    const networkInterfaceOverrides = { ...current.networkInterfaceOverrides };
    for (const chk of $$('#settings-net-ifaces-list input[type="checkbox"]')) {
      const heuristic = chk.dataset.heuristicVisible === 'true';
      if (chk.checked === heuristic) delete networkInterfaceOverrides[chk.dataset.iface];
      else networkInterfaceOverrides[chk.dataset.iface] = chk.checked;
    }
    // Carry-forward, same reason (and same CURRENT source) as networkInterfaceOverrides above:
    // this panel only renders interfaces present on the host right now, so a stored bind-host whose
    // interface is temporarily absent (e.g. a VPN/Tailscale that is down) has no checkbox this time.
    // Reading appBindHosts from the checkboxes alone would silently drop it -- and because every
    // Save submits appBindHosts, saving ANY setting would then unpublish that address on the next
    // republish. Rendered checkboxes stay authoritative (an unchecked present interface is a real
    // removal); saved addresses that have no checkbox to carry them forward are preserved.
    const bindChecks = $$('#settings-app-bind-hosts-list input[type="checkbox"]');
    const renderedBindAddrs = new Set(bindChecks.map((chk) => chk.dataset.address));
    const appBindHosts = [...new Set([
      ...bindChecks
        .filter((chk) => chk.checked && chk.dataset.address !== '127.0.0.1')
        .map((chk) => chk.dataset.address),
      ...(current.appBindHosts || [])
        .filter((addr) => addr !== '127.0.0.1' && !renderedBindAddrs.has(addr)),
    ])];
    const vcpusVal = $('#settings-pool-max-vcpus').value;
    const memVal = $('#settings-pool-max-memory-mb').value;
    const adbStartVal = $('#settings-adb-port-start').value;
    const adbEndVal = $('#settings-adb-port-end').value;
    const settings = await api('/settings', {
      method: 'PUT',
      body: JSON.stringify({
        backupDir, networkInterfaceOverrides, appBindHosts,
        declaredInterfaces: collectDeclaredIfaces(),
        backupKeepPerInstance: Math.max(0, Math.floor(Number($('#settings-backup-keep').value) || 0)),
        videoSessionMemoryMb: Math.min(4096, Math.max(0, Math.floor(Number($('#settings-video-memory').value) || 0))),
        operatorPoolMaxVcpus: vcpusVal ? Number(vcpusVal) : null,
        operatorPoolMaxMemoryMb: memVal ? Number(memVal) : null,
        encodeBackend: $('#settings-encode-backend').value || null,
        // #70: '' (automatic/env) -> null, else the chosen word -> boolean.
        defaultUnprivileged: $('#settings-default-unprivileged').value === 'unprivileged' ? true
          : $('#settings-default-unprivileged').value === 'privileged' ? false : null,
        // #71: '' (automatic/env) -> null, else the provider word.
        knockProvider: $('#settings-knock-provider').value || null,
        adbPortStart: adbStartVal ? Number(adbStartVal) : null,
        adbHost: $('#settings-adb-host').value.trim() || null,
        adbPortEnd: adbEndVal ? Number(adbEndVal) : null,
      }),
    });
    fillBackupDirSelect(settings);
    $('#settings-backup-keep').value = settings.backupKeepPerInstance || 0;
    $('#settings-video-memory').value = settings.videoSessionMemoryMb ?? 384;
    $('#settings-encode-backend').value = settings.encodeBackend || '';
    $('#settings-default-unprivileged').value = settings.defaultUnprivileged === true ? 'unprivileged'
      : settings.defaultUnprivileged === false ? 'privileged' : '';
    $('#settings-knock-provider').value = settings.knockProvider || '';
    $('#settings-adb-port-start').value = settings.adbPortStart || '';
    $('#settings-adb-host').value = settings.adbHost || '';
    $('#settings-adb-port-end').value = settings.adbPortEnd || '';
    renderDeclaredIfaces(settings.declaredInterfaces || []); // reflect the normalized/deduped stored value
    networkInterfacesCache = null; // the new filter/declared list (if changed above) applies to this list too, and to the per-instance Configure panel next time it opens
    renderAppBindHostsList(settings.appBindHosts || [], await loadNetworkInterfacesCache(), appPublishMode);
    saved.hidden = false;
    loadClientSettings();
  } catch (e) {
    alert(e.message);
  }
});

// #71 piece 2 -- "Finalise ownership labels": recreate instances whose container predates the
// Docker ownership label so the filtering proxy recognises them. Admin-only (the server enforces
// it too). Running instances are briefly rebooted; the confirm says so.
const migrateOwnershipBtn = $('#settings-migrate-ownership');
if (migrateOwnershipBtn) {
  migrateOwnershipBtn.addEventListener('click', async () => {
    if (!confirm(t('settings.ownershipMigration.confirm'))) return;
    const note = $('#settings-migrate-ownership-note');
    migrateOwnershipBtn.disabled = true;
    note.textContent = t('settings.ownershipMigration.running');
    try {
      const r = await api('/instances/migrate-ownership', { method: 'POST' });
      note.textContent = t('settings.ownershipMigration.done')
        .replace('{migrated}', r.migrated.length)
        .replace('{skipped}', r.skipped.length)
        .replace('{errors}', r.errors.length);
    } catch (e) {
      note.textContent = e.message;
    } finally {
      migrateOwnershipBtn.disabled = false;
    }
  });
}

// Per-operator resource quota fields (docs/ROADMAP.md Phase 7, 25/10/2026, see src/lib/
// quotas.js) -- shown only on operator rows (admin has no limit, viewer can never create/
// configure an instance so a quota on one would never do anything). Fire-and-save on change,
// same pattern as the Identities role <select> just below: no separate "Save" button, empty =
// unlimited for that dimension. Shared by the "+ New local user" dialog and loadIdentities(), since quotas are
// keyed by user id regardless of which auth backend produced it.
function appendQuotaFields(li, userId, role, quotasById) {
  if (role !== 'operator') return;
  const q = quotasById.get(userId) || {};
  const vcpuInput = document.createElement('input');
  vcpuInput.type = 'number';
  vcpuInput.min = '1';
  vcpuInput.className = 'quota-input';
  vcpuInput.title = t('quotas.vcpuLabel');
  vcpuInput.placeholder = t('quotas.vcpuLabel');
  vcpuInput.value = q.maxVcpus || '';
  const ramInput = document.createElement('input');
  ramInput.type = 'number';
  ramInput.min = '1';
  ramInput.step = '256';
  ramInput.className = 'quota-input';
  ramInput.title = t('quotas.ramLabel');
  ramInput.placeholder = t('quotas.ramLabel');
  ramInput.value = q.maxMemoryMb || '';
  const save = async () => {
    try {
      await api(`/quotas/${encodeURIComponent(userId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          maxVcpus: vcpuInput.value ? Number(vcpuInput.value) : null,
          maxMemoryMb: ramInput.value ? Number(ramInput.value) : null,
        }),
      });
    } catch (e) {
      alert(e.message);
    }
  };
  vcpuInput.addEventListener('change', save);
  ramInput.addEventListener('change', save);
  li.appendChild(vcpuInput);
  li.appendChild(ramInput);
}

// Unified identity management (docs/ROADMAP.md Phase 7, redesigned 26/10/2026) -- admin, any
// auth mode other than "none". One table for both local accounts and OIDC identities (see
// routes/auth.js's GET /identities -- each row carries `source: 'local'|'oidc'`), since they
// share the exact same role/quota concepts underneath. Only `source: 'local'` rows get an email
// field and a password-reset button; an OIDC row has neither (its password lives at the IdP,
// its email if any comes from the IdP's own claims, not stored here) and has no "new" dialog --
// it only exists once it has actually logged in (see routes/auth.js's /oidc/callback), an admin
// only ever approves/changes/revokes one that already showed up.
// Setup wizard (26/10/2026) -- "none" mode has no identities to manage, so loadIdentities()
// renders this instead: create the first local admin NOW (live, no restart -- see
// routes/auth.js's /setup/admin), then show the exact .env line + restart command and poll GET
// /me until a human has actually done that restart, rather than trying to flip
// REDROID_FORGE_AUTH and recreate this container from inside itself (see that route's own
// comment on why that is not worth the risk). The poll is the "check it took effect"; the login
// dialog that appears after the page reloads (authUi.js's normal gate, nothing special needed
// here) is the actual end-to-end validation -- if that login works, the whole chain (admin
// created + .env edited + container restarted) really worked.
let setupPollInterval = null;
async function renderSetupWizard(list) {
  clearInterval(setupPollInterval);
  setupPollInterval = null;
  $('#tab-identities .tab-intro').textContent = t('setup.intro');
  let status;
  try {
    status = await api('/auth/setup/status');
  } catch (e) {
    list.innerHTML = `<li class="fail-text">${t('common.error', { msg: e.message })}</li>`;
    return;
  }
  list.innerHTML = '';
  const li = document.createElement('li');

  if (status.localUsernames.length === 0) {
    const form = document.createElement('form');
    form.className = 'setup-form';
    const userInput = document.createElement('input');
    userInput.placeholder = t('setup.username');
    userInput.required = true;
    userInput.autocomplete = 'username';
    const passInput = document.createElement('input');
    passInput.type = 'password';
    passInput.placeholder = t('setup.password');
    passInput.required = true;
    passInput.autocomplete = 'new-password';
    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.textContent = t('setup.createAdmin');
    const errorEl = document.createElement('p');
    errorEl.className = 'fail-text';
    errorEl.hidden = true;
    form.append(userInput, passInput, submitBtn, errorEl);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      errorEl.hidden = true;
      try {
        await api('/auth/setup/admin', {
          method: 'POST',
          body: JSON.stringify({ username: userInput.value, password: passInput.value }),
        });
        // Flips settings.json's authMode to "local" right away (PUT /api/auth/mode, 30/10/2026)
        // -- the admin row just created above is exactly what that route's "none -> local"
        // check requires, so this always succeeds here. No more manual .env edit: only a
        // restart is left, shown below.
        await api('/auth/mode', { method: 'PUT', body: JSON.stringify({ mode: 'local' }) });
        renderSetupWizard(list);
      } catch (e) {
        errorEl.hidden = false;
        errorEl.textContent = e.message;
      }
    });
    li.appendChild(form);
    list.appendChild(li);
    return;
  }

  const created = document.createElement('p');
  created.textContent = t('setup.adminCreated', { username: status.localUsernames.join(', ') });
  li.appendChild(created);

  // "restart", not "up -d" -- a mode/settings change lives in backend/data/settings.json (a
  // bind-mounted data file), never in .env or the image, so "up -d" sees no config diff and
  // does nothing at all (real gotcha hit live, 30/10/2026) -- only an actual restart re-reads it.
  const restartCmd = status.repoDir ? `cd ${status.repoDir} && docker compose restart` : 'docker compose restart';
  const savedRow = document.createElement('p');
  savedRow.textContent = t('setup.modeSaved');
  li.appendChild(savedRow);
  {
    const row = document.createElement('p');
    const code = document.createElement('code');
    code.textContent = restartCmd;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'secondary';
    copyBtn.textContent = t('common.copy');
    copyBtn.addEventListener('click', () => navigator.clipboard.writeText(restartCmd).catch(() => {}));
    row.append(`${t('setup.restartLabel')} `, code, ' ', copyBtn);
    li.appendChild(row);
  }

  const waiting = document.createElement('p');
  waiting.className = 'muted';
  waiting.textContent = t('setup.waiting');
  li.appendChild(waiting);
  list.appendChild(li);

  setupPollInterval = setInterval(async () => {
    try {
      const me = await fetch('/api/auth/me').then((r) => r.json());
      if (me.authMode !== 'none') {
        clearInterval(setupPollInterval);
        waiting.className = '';
        waiting.textContent = t('setup.activated');
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.textContent = t('setup.reloadNow');
        reloadBtn.addEventListener('click', () => window.location.reload());
        li.appendChild(reloadBtn);
      }
    } catch {
      // a transient fetch failure here just means the next tick tries again -- the container
      // may well be mid-restart right now, which is exactly the case this is waiting out.
    }
  }, 3000);
}

// Auth-mode switching + OIDC provider management (Identities panel, 30/10/2026) -- admin only
// (AuthUi.canManageSettings()), in every mode including "none" (the OIDC-providers half is
// useful to pre-populate before ever leaving "none"; see PUT /api/auth/mode's own comment on
// why "oidc" alone is never offered as a target here). Mode changes still need a restart (same
// "this container holds the Docker socket" reasoning as the setup wizard above) -- this reuses
// that exact poll-GET-/me-until-it-takes-effect pattern, generalized to any target mode instead
// of just "local".
const ALLOWED_MODE_TRANSITIONS_UI = { local: ['both', 'none'], both: ['local'] };
let authModePollInterval = null;

async function showAuthModeRestartNotice(resultEl, target) {
  clearInterval(authModePollInterval);
  authModePollInterval = null;
  const status = await api('/auth/setup/status').catch(() => ({}));
  // "restart", not "up -d" -- see renderSetupWizard's own comment on this same gotcha.
  const restartCmd = status.repoDir ? `cd ${status.repoDir} && docker compose restart` : 'docker compose restart';
  resultEl.hidden = false;
  resultEl.className = '';
  resultEl.innerHTML = '';
  const msg = document.createElement('p');
  msg.textContent = t('authmode.saved', { mode: target });
  const row = document.createElement('p');
  const code = document.createElement('code');
  code.textContent = restartCmd;
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'secondary';
  copyBtn.textContent = t('common.copy');
  copyBtn.addEventListener('click', () => navigator.clipboard.writeText(restartCmd).catch(() => {}));
  row.append(`${t('setup.restartLabel')} `, code, ' ', copyBtn);
  const waiting = document.createElement('p');
  waiting.className = 'muted';
  waiting.textContent = t('setup.waiting');
  resultEl.append(msg, row, waiting);

  authModePollInterval = setInterval(async () => {
    try {
      const me = await fetch('/api/auth/me').then((r) => r.json());
      if (me.authMode === target) {
        clearInterval(authModePollInterval);
        authModePollInterval = null;
        waiting.textContent = t('setup.activated');
        const reloadBtn = document.createElement('button');
        reloadBtn.type = 'button';
        reloadBtn.textContent = t('setup.reloadNow');
        reloadBtn.addEventListener('click', () => window.location.reload());
        resultEl.appendChild(reloadBtn);
      }
    } catch {
      // mid-restart, same as the setup wizard's own poll -- the next tick tries again.
    }
  }, 3000);
}

async function switchAuthMode(resultEl, current, target) {
  resultEl.hidden = false;
  resultEl.className = '';
  resultEl.textContent = '';
  if (target === 'none' && !confirm(t('authmode.confirmNone'))) return;
  try {
    await api('/auth/mode', {
      method: 'PUT',
      body: JSON.stringify({ mode: target, ...(target === 'none' ? { confirm: true } : {}) }),
    });
    await showAuthModeRestartNotice(resultEl, target);
  } catch (e) {
    resultEl.className = 'fail-text';
    resultEl.textContent = e.message;
  }
}

function buildAuthModeSection(mode) {
  const section = document.createElement('div');
  const badge = document.createElement('p');
  const strong = document.createElement('strong');
  strong.textContent = mode;
  badge.append(`${t('authmode.current')} `, strong);
  section.appendChild(badge);

  const resultEl = document.createElement('p');
  resultEl.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'toolbar';
  for (const target of (ALLOWED_MODE_TRANSITIONS_UI[mode] || [])) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary';
    btn.textContent = t(`authmode.switchTo.${target}`);
    btn.addEventListener('click', () => switchAuthMode(resultEl, mode, target));
    actions.appendChild(btn);
  }
  section.appendChild(actions);
  section.appendChild(resultEl);
  return section;
}

// Plain entry shape {id, label, issuerUrl, clientId, clientSecret} -- same fields
// addProvider/updateProvider validate server-side (src/lib/oidc.js). One inline form, reused
// for both "+ Add provider" and "Edit": editing locks the id field (it is the array key) and
// leaves clientSecret blank with a placeholder explaining that blank means "keep the current
// one" -- GET /auth/oidc-providers never hands a secret back out to fill it with (see
// routes/auth.js's own comment on that route).
function buildOidcProviderForm({ existing, onDone }) {
  const form = document.createElement('form');
  form.className = 'setup-form';
  const idInput = document.createElement('input');
  idInput.placeholder = t('oidcProviders.idPlaceholder');
  idInput.required = true;
  idInput.disabled = !!existing;
  idInput.value = existing ? existing.id : '';
  const labelInput = document.createElement('input');
  labelInput.placeholder = t('oidcProviders.labelPlaceholder');
  labelInput.required = true;
  labelInput.value = existing ? existing.label : '';
  const issuerInput = document.createElement('input');
  issuerInput.placeholder = t('oidcProviders.issuerPlaceholder');
  issuerInput.required = true;
  issuerInput.value = existing ? existing.issuerUrl : '';
  const clientIdInput = document.createElement('input');
  clientIdInput.placeholder = t('oidcProviders.clientIdPlaceholder');
  clientIdInput.required = true;
  clientIdInput.value = existing ? existing.clientId : '';
  const secretInput = document.createElement('input');
  secretInput.type = 'password';
  secretInput.autocomplete = 'off';
  secretInput.placeholder = existing ? t('oidcProviders.secretKeepPlaceholder') : t('oidcProviders.secretPlaceholder');
  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.textContent = existing ? t('oidcProviders.save') : t('oidcProviders.add');
  const errorEl = document.createElement('p');
  errorEl.className = 'fail-text';
  errorEl.hidden = true;
  form.append(idInput, labelInput, issuerInput, clientIdInput, secretInput, submitBtn, errorEl);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errorEl.hidden = true;
    const body = { id: idInput.value, label: labelInput.value, issuerUrl: issuerInput.value, clientId: clientIdInput.value };
    if (secretInput.value) body.clientSecret = secretInput.value;
    try {
      if (existing) {
        await api(`/auth/oidc-providers/${encodeURIComponent(existing.id)}`, { method: 'PUT', body: JSON.stringify(body) });
      } else {
        await api('/auth/oidc-providers', { method: 'POST', body: JSON.stringify(body) });
      }
      onDone();
    } catch (e) {
      errorEl.hidden = false;
      errorEl.textContent = e.message;
    }
  });
  return form;
}

async function buildOidcProvidersSection() {
  const section = document.createElement('div');
  const heading = document.createElement('p');
  heading.innerHTML = '';
  const strongHeading = document.createElement('strong');
  strongHeading.textContent = t('oidcProviders.heading');
  heading.appendChild(strongHeading);
  section.appendChild(heading);

  const listEl = document.createElement('ul');
  listEl.className = 'doctor-list';
  section.appendChild(listEl);

  const formHolder = document.createElement('div');
  section.appendChild(formHolder);

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.textContent = t('oidcProviders.new');

  async function refresh() {
    listEl.innerHTML = `<li class="muted">${t('common.loading')}</li>`;
    formHolder.innerHTML = '';
    let providers;
    try {
      providers = await api('/auth/oidc-providers');
    } catch (e) {
      listEl.innerHTML = `<li class="fail-text">${t('common.error', { msg: e.message })}</li>`;
      return;
    }
    listEl.innerHTML = '';
    if (providers.length === 0) listEl.innerHTML = `<li class="muted">${t('oidcProviders.none')}</li>`;
    for (const p of providers) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `${p.label} (${p.id}) — ${p.issuerUrl}`;
      li.appendChild(label);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'secondary';
      editBtn.textContent = t('oidcProviders.edit');
      editBtn.addEventListener('click', () => {
        formHolder.innerHTML = '';
        formHolder.appendChild(buildOidcProviderForm({ existing: p, onDone: refresh }));
      });
      li.appendChild(editBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'secondary';
      delBtn.textContent = t('identities.delete');
      delBtn.addEventListener('click', async () => {
        if (!confirm(t('oidcProviders.deleteConfirm', { label: p.label }))) return;
        try {
          await api(`/auth/oidc-providers/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          refresh();
        } catch (e) {
          alert(e.message);
        }
      });
      li.appendChild(delBtn);
      listEl.appendChild(li);
    }
  }

  addBtn.addEventListener('click', () => {
    formHolder.innerHTML = '';
    formHolder.appendChild(buildOidcProviderForm({ existing: null, onDone: refresh }));
  });
  section.appendChild(addBtn);

  await refresh();
  return section;
}

async function renderAuthModePanel() {
  const panel = $('#auth-mode-panel');
  if (!AuthUi.canManageSettings()) { panel.hidden = true; return; }
  panel.hidden = false;
  panel.innerHTML = '';
  clearInterval(authModePollInterval);
  authModePollInterval = null;
  const mode = AuthUi.authMode();
  if (mode !== 'none') panel.appendChild(buildAuthModeSection(mode));
  panel.appendChild(await buildOidcProvidersSection());
}

// Non-admin "My account" view of the same tab (1.0.0-beta.10) -- the self-service link routes
// (routes/auth.js /me/links) were always open to any local account, but the only UI for them sat
// in the admin-only identities table, so a plain user had no way to link their SSO account.
async function renderMyAccount(list) {
  $('#btn-new-user').hidden = true;
  $('#auth-mode-panel').hidden = true;
  $('#tab-identities .tab-intro').textContent = t('identities.myIntro');
  try {
    const [linksRes, providers] = await Promise.all([
      fetch('/api/auth/me/links'),
      fetch('/api/auth/oidc/providers').then((r) => (r.ok ? r.json() : [])),
    ]);
    list.innerHTML = '';
    const me = AuthUi.currentUser();
    const head = document.createElement('li');
    head.textContent = `${me.username || me.id} (${me.role})`;
    list.appendChild(head);
    if (linksRes.status === 403) {
      const note = document.createElement('li');
      note.className = 'muted';
      note.textContent = t('identities.myOnlyLocal');
      list.appendChild(note);
      return;
    }
    if (!linksRes.ok) throw new Error(`HTTP ${linksRes.status}`);
    const links = await linksRes.json();
    const linksLi = document.createElement('li');
    linksLi.className = 'identity-links';
    for (const lnk of links) {
      const tag = document.createElement('span');
      tag.className = 'muted';
      tag.textContent = `↳ ${lnk.username} [${lnk.providerLabel || lnk.providerId}]`;
      linksLi.appendChild(tag);
      const unlinkBtn = document.createElement('button');
      unlinkBtn.type = 'button';
      unlinkBtn.className = 'secondary';
      unlinkBtn.textContent = t('identities.unlink');
      unlinkBtn.addEventListener('click', async () => {
        try {
          await api(`/auth/me/links/${encodeURIComponent(lnk.externalId)}`, { method: 'DELETE' });
          loadIdentities();
        } catch (e) {
          alert(e.message);
        }
      });
      linksLi.appendChild(unlinkBtn);
    }
    for (const p of providers) {
      if (links.some((lnk) => lnk.providerId === p.id)) continue;
      const linkA = document.createElement('a');
      linkA.className = 'link-btn';
      linkA.href = `/api/auth/me/links/${encodeURIComponent(p.id)}/start`;
      linkA.textContent = t('identities.linkProvider', { provider: p.label });
      linksLi.appendChild(linkA);
    }
    if (links.length === 0 && providers.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted';
      none.textContent = t('identities.noLinks');
      linksLi.appendChild(none);
    }
    list.appendChild(linksLi);
  } catch (e) {
    list.innerHTML = '';
    const err = document.createElement('li');
    err.className = 'fail-text';
    err.textContent = t('common.error', { msg: e.message });
    list.appendChild(err);
  }
}

// #58: API tokens for scripts and tools, in the Identities tab for every logged-in account (each
// sees and manages its own; an admin sees everyone's, and the legacy loopback trust switch).
async function renderApiTokensPanel() {
  const panel = $('#api-tokens-panel');
  if (AuthUi.authMode() === 'none') { panel.hidden = true; panel.innerHTML = ''; return; }
  panel.hidden = false;
  panel.innerHTML = '';

  const heading = document.createElement('p');
  const strong = document.createElement('strong');
  strong.textContent = t('apiTokens.heading');
  heading.appendChild(strong);
  panel.appendChild(heading);
  const intro = document.createElement('p');
  intro.className = 'muted';
  intro.textContent = t('apiTokens.intro');
  panel.appendChild(intro);

  const trustHolder = document.createElement('div');
  panel.appendChild(trustHolder);
  const listEl = document.createElement('ul');
  listEl.className = 'doctor-list';
  panel.appendChild(listEl);
  const created = document.createElement('div');
  panel.appendChild(created);

  const fmt = (ms) => (ms ? new Date(ms).toLocaleString() : t('apiTokens.never'));

  async function refresh() {
    listEl.innerHTML = `<li class="muted">${t('common.loading')}</li>`;
    trustHolder.innerHTML = '';
    let data;
    try {
      data = await api('/api-tokens');
    } catch (e) {
      listEl.innerHTML = '';
      const li = document.createElement('li');
      li.className = e.status === 403 ? 'muted' : 'fail-text';
      li.textContent = e.status === 403 ? e.message : t('common.error', { msg: e.message });
      listEl.appendChild(li);
      return;
    }

    if (data.loopbackTrust) {
      const p = document.createElement('p');
      const on = data.loopbackTrust.enabled;
      const label = document.createElement('span');
      label.className = on ? 'warn-text' : 'muted';
      label.textContent = on ? t('apiTokens.trustOn') : t('apiTokens.trustOff');
      p.appendChild(label);
      if (data.loopbackTrust.source === 'env') {
        const note = document.createElement('span');
        note.className = 'muted';
        note.textContent = ` ${t('apiTokens.trustEnv')}`;
        p.appendChild(note);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary';
        btn.textContent = on ? t('apiTokens.trustTurnOff') : t('apiTokens.trustTurnOn');
        btn.addEventListener('click', async () => {
          if (!on && !confirm(t('apiTokens.trustTurnOnConfirm'))) return;
          try {
            await api('/api-tokens/loopback-trust', { method: 'PUT', body: JSON.stringify({ enabled: !on }) });
            refresh();
          } catch (e) { alert(e.message); }
        });
        p.appendChild(document.createTextNode(' '));
        p.appendChild(btn);
      }
      trustHolder.appendChild(p);
    }

    listEl.innerHTML = '';
    if (data.tokens.length === 0) listEl.innerHTML = `<li class="muted">${t('apiTokens.none')}</li>`;
    for (const tok of data.tokens) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      const owner = tok.mine ? '' : ` — ${tok.ownerUsername || tok.ownerId}`;
      const scope = tok.readOnly ? t('apiTokens.readOnly') : t('apiTokens.readWrite');
      const expiry = tok.expiresAt ? t('apiTokens.expires', { when: fmt(tok.expiresAt) }) : t('apiTokens.noExpiry');
      label.textContent = `${tok.name}${owner} [${scope}] · ${t('apiTokens.lastUsed', { when: fmt(tok.lastUsedAt) })} · ${expiry}`;
      li.appendChild(label);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'secondary';
      del.textContent = t('apiTokens.revoke');
      del.addEventListener('click', async () => {
        if (!confirm(t('apiTokens.revokeConfirm', { name: tok.name }))) return;
        try {
          await api(`/api-tokens/${encodeURIComponent(tok.id)}`, { method: 'DELETE' });
          refresh();
        } catch (e) { alert(e.message); }
      });
      li.appendChild(del);
      listEl.appendChild(li);
    }
  }

  const form = document.createElement('form');
  form.className = 'api-token-form';
  const name = document.createElement('input');
  name.type = 'text';
  name.required = true;
  name.maxLength = 64;
  name.placeholder = t('apiTokens.namePlaceholder');
  const roLabel = document.createElement('label');
  const ro = document.createElement('input');
  ro.type = 'checkbox';
  ro.checked = true;
  roLabel.appendChild(ro);
  roLabel.appendChild(document.createTextNode(` ${t('apiTokens.readOnlyOption')}`));
  const exp = document.createElement('select');
  for (const [v, key] of [['', 'apiTokens.noExpiry'], ['30', 'apiTokens.days30'], ['90', 'apiTokens.days90'], ['365', 'apiTokens.days365']]) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = t(key);
    exp.appendChild(o);
  }
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = t('apiTokens.create');
  form.append(name, roLabel, exp, submit);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    created.innerHTML = '';
    try {
      const out = await api('/api-tokens', {
        method: 'POST',
        body: JSON.stringify({ name: name.value, readOnly: ro.checked, expiresInDays: exp.value || null }),
      });
      const box = document.createElement('div');
      box.className = 'api-token-created';
      const warn = document.createElement('p');
      warn.className = 'warn-text';
      warn.textContent = t('apiTokens.createdOnce');
      const code = document.createElement('code');
      code.textContent = out.token;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'secondary';
      copy.textContent = t('apiTokens.copy');
      copy.addEventListener('click', () => navigator.clipboard?.writeText(out.token));
      const usage = document.createElement('p');
      usage.className = 'muted';
      usage.textContent = t('apiTokens.usage');
      box.append(warn, code, document.createTextNode(' '), copy, usage);
      created.appendChild(box);
      name.value = '';
      refresh();
    } catch (e) { alert(e.message); }
  });
  panel.appendChild(form);

  await refresh();
}

async function loadIdentities() {
  renderApiTokensPanel();
  const list = $('#identities-list');
  list.innerHTML = `<li class="muted">${t('common.loading')}</li>`;
  if (!AuthUi.isAdmin()) return renderMyAccount(list);
  $('#btn-new-user').hidden = !AuthUi.localEnabled();
  if (AuthUi.authMode() === 'none') {
    renderAuthModePanel(); // mode-switch buttons stay hidden for "none"; OIDC providers CRUD still shows
    return renderSetupWizard(list);
  }
  clearInterval(setupPollInterval);
  setupPollInterval = null;
  $('#tab-identities .tab-intro').textContent = t('identities.intro');
  renderAuthModePanel();
  try {
    const [identities, quotas, providers] = await Promise.all([
      api('/auth/identities'), api('/quotas'), fetch('/api/auth/oidc/providers').then((r) => (r.ok ? r.json() : [])),
    ]);
    const quotasById = new Map(quotas.map((q) => [q.userId, q]));
    list.innerHTML = '';
    if (identities.length === 0) list.innerHTML = `<li class="muted">${t('identities.none')}</li>`;
    for (const idn of identities) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      const sourceTag = idn.source === 'local' ? t('identities.source.local') : (idn.providerLabel || idn.providerId || '?');
      const who = `${idn.username} [${sourceTag}]`;
      label.textContent = idn.role ? `${who} (${idn.role})` : `${who} — ${t('identities.pending')}`;
      li.appendChild(label);

      if (idn.source === 'local') {
        const emailInput = document.createElement('input');
        emailInput.type = 'email';
        emailInput.placeholder = t('identities.emailPlaceholder');
        emailInput.value = idn.email || '';
        emailInput.addEventListener('change', async () => {
          try {
            await api(`/auth/identities/${encodeURIComponent(idn.id)}/email`, {
              method: 'PUT',
              body: JSON.stringify({ email: emailInput.value || null }),
            });
          } catch (e) {
            alert(e.message);
            emailInput.value = idn.email || '';
          }
        });
        li.appendChild(emailInput);
      }

      const roleSelect = document.createElement('select');
      // A local row always has a role from creation -- '' (pending) only makes sense for an
      // OIDC row that has never been approved yet.
      const roleOptions = idn.source === 'local' ? ['viewer', 'operator', 'admin'] : ['', 'viewer', 'operator', 'admin'];
      for (const value of roleOptions) {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = value || t('identities.pending');
        roleSelect.appendChild(opt);
      }
      roleSelect.value = idn.role || '';
      roleSelect.addEventListener('change', async () => {
        try {
          await api(`/auth/identities/${encodeURIComponent(idn.id)}/role`, {
            method: 'PUT',
            body: JSON.stringify({ role: roleSelect.value || null }),
          });
          loadIdentities();
        } catch (e) {
          alert(e.message);
          roleSelect.value = idn.role || '';
        }
      });
      li.appendChild(roleSelect);
      appendQuotaFields(li, idn.id, idn.role, quotasById);

      if (idn.source === 'local') {
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'secondary';
        resetBtn.textContent = t('identities.resetPassword');
        resetBtn.addEventListener('click', async () => {
          const password = prompt(t('identities.resetPasswordPrompt', { username: idn.username }));
          if (!password) return;
          try {
            await api(`/auth/identities/${encodeURIComponent(idn.id)}/password`, {
              method: 'PUT',
              body: JSON.stringify({ password }),
            });
          } catch (e) {
            alert(e.message);
          }
        });
        li.appendChild(resetBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'secondary';
      delBtn.textContent = t('identities.delete');
      delBtn.disabled = AuthUi.currentUser() && AuthUi.currentUser().id === idn.id;
      delBtn.addEventListener('click', async () => {
        // #69: removing an identity also takes it out of its instances -- say which ones first.
        let affected = [];
        try { affected = await api(`/auth/identities/${encodeURIComponent(idn.id)}/instances`); } catch { /* confirm without the list */ }
        let msg = t('identities.deleteConfirm', { username: idn.username });
        if (affected.length) {
          msg += `\n\n${t('identities.deleteAffects')}\n${affected.map((a) => `- ${a.name}`
            + (a.leftWithoutOwner ? ` ${t('identities.deleteToYou')}` : '')
            + (a.wasCreator ? ` ${t('identities.deleteQuotaToYou')}` : '')).join('\n')}`;
        }
        if (!confirm(msg)) return;
        try {
          await api(`/auth/identities/${encodeURIComponent(idn.id)}`, { method: 'DELETE' });
          loadIdentities();
        } catch (e) {
          alert(e.message);
        }
      });
      li.appendChild(delBtn);
      list.appendChild(li);

      // Linked login methods (26/10/2026, see routes/auth.js's accountLinks.js-backed routes)
      // -- only a `local` row can be a link anchor. Adding a link is self-service only (own
      // row, proven by actually logging into that provider right now, see /me/links/:id/start);
      // an admin viewing someone else's row can still see/revoke, never add on their behalf.
      if (idn.source === 'local') {
        const isOwnRow = AuthUi.currentUser() && AuthUi.currentUser().id === idn.id;
        const linksLi = document.createElement('li');
        linksLi.className = 'identity-links';
        try {
          const links = await api(`/auth/identities/${encodeURIComponent(idn.id)}/links`);
          for (const lnk of links) {
            const tag = document.createElement('span');
            tag.className = 'muted';
            tag.textContent = `↳ ${lnk.username} [${lnk.providerLabel || lnk.providerId}]`;
            linksLi.appendChild(tag);
            const unlinkBtn = document.createElement('button');
            unlinkBtn.type = 'button';
            unlinkBtn.className = 'secondary';
            unlinkBtn.textContent = t('identities.unlink');
            unlinkBtn.addEventListener('click', async () => {
              try {
                await api(`/auth/identities/${encodeURIComponent(idn.id)}/links/${encodeURIComponent(lnk.externalId)}`, { method: 'DELETE' });
                loadIdentities();
              } catch (e) {
                alert(e.message);
              }
            });
            linksLi.appendChild(unlinkBtn);
          }
          if (isOwnRow) {
            for (const p of providers) {
              if (links.some((lnk) => lnk.providerId === p.id)) continue;
              const linkA = document.createElement('a');
              linkA.className = 'link-btn';
              linkA.href = `/api/auth/me/links/${encodeURIComponent(p.id)}/start`;
              linkA.textContent = t('identities.linkProvider', { provider: p.label });
              linksLi.appendChild(linkA);
            }
          }
          if (links.length === 0 && (!isOwnRow || providers.length === 0)) {
            const none = document.createElement('span');
            none.className = 'muted';
            none.textContent = t('identities.noLinks');
            linksLi.appendChild(none);
          }
        } catch (e) {
          linksLi.innerHTML = `<span class="fail-text">${t('common.error', { msg: e.message })}</span>`;
        }
        list.appendChild(linksLi);
      }
    }
  } catch (e) {
    list.innerHTML = `<li class="fail-text">${t('common.error', { msg: e.message })}</li>`;
  }
}

const newUserDialog = $('#new-user-dialog');
$('#btn-new-user').addEventListener('click', () => newUserDialog.showModal());
$('#btn-cancel-new-user').addEventListener('click', () => newUserDialog.close());
$('#new-user-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  try {
    await api('/auth/identities', {
      method: 'POST',
      body: JSON.stringify({
        username: form.username.value, password: form.password.value, role: form.role.value, email: form.email.value || null,
      }),
    });
    form.reset();
    newUserDialog.close();
    loadIdentities();
  } catch (e) {
    alert(e.message);
  }
});

const DOCTOR_STATUS_ORDER = { fail: 0, warn: 1, ok: 2 };

// #47: one button per action of a Doctor check. Labels are i18n keys from the backend.
function buildDoctorActions(actions) {
  const wrap = document.createElement('div');
  wrap.className = 'doctor-actions';
  for (const a of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary';
    btn.textContent = t(a.label, a.params || {});
    if (a.kind === 'open') {
      btn.addEventListener('click', () => switchTab(a.tab));
    } else if (a.kind === 'url') {
      btn.textContent += ' ↗';
      btn.addEventListener('click', () => window.open(a.href, '_blank', 'noopener'));
    } else if (a.kind === 'call') {
      btn.addEventListener('click', async () => {
        if (a.confirm && !confirm(t(a.confirm, a.params || {}))) return;
        btn.disabled = true;
        try {
          await api(a.path, { method: a.method || 'POST', ...(a.body ? { body: JSON.stringify(a.body) } : {}) });
        } catch (e) {
          alert(e.message);
        }
        loadDoctor();
        loadInstances({ silent: true });
      });
    } else continue;
    wrap.appendChild(btn);
  }
  return wrap;
}

async function loadDoctor() {
  const list = $('#doctor-list');
  list.innerHTML = `<li>${t('doctor.running')}</li>`;
  try {
    const result = await api('/doctor');
    // A non-admin gets { scope: 'user', hostProblem, checks } (1.0.0-beta.11, routes/doctor.js):
    // only their own instances' checks, and a plain notice instead of the host's details.
    const checks = Array.isArray(result) ? result : result.checks;
    // Worst first (15/11/2026, explicit ask): what needs attention should never be buried below
    // a page of green checks. A stable sort, so checks that tie on status keep the backend's own
    // order among themselves (whatever sequence doctor.js runs them in) rather than reshuffling
    // for no reason -- Array.prototype.sort is spec-guaranteed stable since ES2019.
    const sorted = checks.slice().sort((a, b) => (DOCTOR_STATUS_ORDER[a.status] ?? 1) - (DOCTOR_STATUS_ORDER[b.status] ?? 1));
    list.innerHTML = '';
    if (!Array.isArray(result) && result.hostProblem) {
      const li = document.createElement('li');
      li.className = 'doctor-item';
      const label = document.createElement('div');
      label.className = 'label';
      label.innerHTML = '<span class="status-dot fail"></span> ';
      label.appendChild(document.createTextNode(t('doctor.hostProblem')));
      li.appendChild(label);
      list.appendChild(li);
    }
    for (const c of sorted) {
      const li = document.createElement('li');
      li.className = 'doctor-item';
      li.innerHTML = `
        <div class="label"><span class="status-dot ${c.status}"></span> ${c.label || c.id}</div>
        <p class="detail">${c.detail || ''}</p>
        ${c.fix ? `<pre>${c.fix.replace(/</g, '&lt;')}</pre>` : ''}
      `;
      // Known-combinations database (1.0.0-beta.4): the check looks for a newer signed database
      // when the Doctor runs; if there is one, offer to apply it right here (admin only on the
      // backend -- a non-admin just gets the error message).
      // #47: what the Doctor offers to do about it, right here (backend lib/doctor.js `action`).
      if (Array.isArray(c.actions) && c.actions.length) li.appendChild(buildDoctorActions(c.actions));
      if (c.id === 'known-db' && c.updateAvailable) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = t('doctor.knownDb.update', { serial: c.remoteSerial });
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = t('doctor.knownDb.updating');
          try {
            const r = await api('/db/update', { method: 'POST' });
            alert(t('doctor.knownDb.updated', { serial: r && r.serial != null ? r.serial : c.remoteSerial }));
          } catch (e) {
            alert(e.message);
          }
          loadDoctor();
          loadInstances({ silent: true }); // support levels come from this database
        });
        li.appendChild(btn);
      }
      list.appendChild(li);
    }
  } catch (e) {
    list.innerHTML = `<li>${t('common.error', { msg: e.message })}</li>`;
  }
}

$('#btn-refresh-instances').addEventListener('click', loadInstances);
ScrcpyLauncher.init({
  button: $('#btn-scrcpy-launcher'),
  dialogEl: $('#scrcpy-launcher-dialog'),
  changed: () => loadInstances({ silent: true }),
  adbHost,
});
$('#btn-refresh-modules').addEventListener('click', loadModules);
$('#btn-refresh-user-modules').addEventListener('click', loadUserModulesTab);
$('#btn-refresh-identities').addEventListener('click', loadIdentities);
$('#btn-run-doctor').addEventListener('click', loadDoctor);

const dialog = $('#new-instance-dialog');
// Hardware encode (hwenc) and decode (hwdec) are two independent options of the instance (see
// the real asymmetry in hwAccel.js: encode is AMD/Intel-only, decode also works on NVIDIA via
// a different driver, and the two have caused a real reproducible hang together on at least
// one AMD GPU -- see both modules' manifests). Neither defaults to checked: this is a public,
// installable project, and a fresh install should just work out of the box without the user
// having to accept anything (same reasoning as gpuMode defaulting to guest) -- turning either
// of these on is an explicit, informed choice, never a silent default. Offered only when the
// chosen image includes the underlying infra AND the CURRENTLY SELECTED gpuMode is "host" (the
// gpu-mode select lives in the same form, see new.gpuMode) AND this host's GPU vendor supports
// that specific capability; otherwise the checkbox is disabled and says why, instead of
// letting the create fail afterwards.
//
// venus3d stays opt-in like the two above -- never auto-checked, same "explicit informed
// choice" reasoning. The one difference: on an NVIDIA host, plain gpuMode=host without it is a
// known-broken combination (stock GBM/Mesa gralloc crash-loops SurfaceFlinger, see the module's
// own README), not just an optional capability you can skip -- so instead of the normal "Ok"
// status it shows a "not recommended" warning for as long as the box stays unticked (see the
// venus3d-specific branch in refreshHwAccelOption below, and the change listener right after
// this dialog's other new-instance-form listeners). Found for real 01/11/2026: an instance
// switched to host without it hit exactly that crash loop.
let imagesById = {};
function hwAccelElements(id) {
  return { chk: $(`#chk-${id}`), status: $(`#${id}-status`) };
}
function setHwAccel(id, { enabled, text, tone }) {
  const { chk, status } = hwAccelElements(id);
  chk.disabled = !enabled;
  if (!enabled) chk.checked = false;
  status.hidden = !text;
  status.className = tone || 'muted';
  status.textContent = text || '';
}
async function refreshHwAccelOption(id) {
  const img = imagesById[$('#image-select').value];
  if (!img) { setHwAccel(id, { enabled: false }); return; }
  if (!img.hwEncCapable) {
    setHwAccel(id, { enabled: false, text: t(`new.${id}NoImage`), tone: 'muted' });
    return;
  }
  const effectiveGpuMode = $('#new-instance-form').gpuMode.value || img.gpuMode;
  if (effectiveGpuMode !== 'host') {
    setHwAccel(id, { enabled: false, text: t(`new.${id}NeedsHost`), tone: 'muted' });
    if (id === 'venus3d') venus3dLastCheck = null;
    return;
  }
  // setHwAccel's "Checking..." step below unconditionally sets checked=false (enabled=false
  // clears it) -- captured here, before that happens, so venus3d's own warn-vs-ok text can
  // still tell whether the user had it ticked.
  const wasChecked = hwAccelElements(id).chk.checked;
  setHwAccel(id, { enabled: false, text: t(`new.${id}Checking`), tone: 'muted' });
  try {
    const m = await api(`/modules/${id}?imageId=${encodeURIComponent(img.id)}`);
    if (imagesById[$('#image-select').value] !== img) return; // another image was chosen meanwhile
    if (m.hostCompatible === false) {
      setHwAccel(id, { enabled: false, text: t(`new.${id}NoHost`, { reason: m.hostIncompatibilityReason }), tone: 'warn-text' });
      if (id === 'venus3d') venus3dLastCheck = null;
    } else if (id === 'venus3d') {
      setHwAccel(id, { enabled: true, text: '', tone: 'muted' });
      hwAccelElements(id).chk.checked = wasChecked;
      venus3dLastCheck = m;
      updateVenus3dStatus();
    } else {
      setHwAccel(id, { enabled: true, text: t(`new.${id}Ok`, { vendor: m.hostGpuVendor || '?' }), tone: 'ok-text' });
    }
  } catch (e) {
    setHwAccel(id, { enabled: false, text: t('common.error', { msg: e.message }), tone: 'fail-text' });
  }
}
// Cache of the last successful /modules/venus3d check in this dialog session (null once gpuMode
// leaves host, or the host isn't NVIDIA) -- lets the checkbox's own change listener redraw the
// warn-vs-ok status text instantly, without a round trip through the function above, which would
// otherwise fight the very click that triggered it (its "Checking..." step force-unchecks the
// box, same as hwdec/hwenc; see wasChecked above for why that matters here).
let venus3dLastCheck = null;
function updateVenus3dStatus() {
  if (!venus3dLastCheck) return;
  const { chk, status } = hwAccelElements('venus3d');
  status.hidden = false;
  if (chk.checked) {
    status.className = 'ok-text';
    status.textContent = t('new.venus3dOk', { vendor: venus3dLastCheck.hostGpuVendor || '?' });
  } else {
    status.className = 'fail-text';
    status.textContent = t('new.venus3dRecommendedWarn');
  }
}
// Encode is a single select (none/hwenc/nvenc), not a checkbox like hwdec: hwenc and nvenc are
// still mutually exclusive by host GPU vendor (hwenc: AMD/Intel, needs gpuMode=host; nvenc:
// NVIDIA). Unlike before 31/10/2026, nvenc no longer needs gpuMode=guest specifically -- its own
// manifest now accepts both "guest" (standalone, a plain memfd transport) and "host" (together
// with the venus3d module active, a real dma-buf import instead -- see nvenc's own README), so on
// an NVIDIA host it is compatible with whichever gpuMode is live either way. Whichever vendor this
// host does NOT have is hidden outright (it will never work on this hardware, not merely "needs a
// setting changed"); the one that does apply is only disabled, with a hint, when gpuMode does not
// match ANY of its compatibleCon.gpuMode values -- that is a live, user-adjustable choice, in
// either form that uses this (the new-instance dialog and the per-instance Configure panel, see
// buildRestartEditRow).
//
// gpuMode here must already be the EFFECTIVE value ('host'/'guest', never '' / image-default) --
// callers resolve that themselves, since what "default" means differs between the two forms.
// Compared against `compatibleCon.gpuMode` from the API response (the manifest's own declared
// requirement) rather than its `compatible` field: that field is computed server-side against
// the catalog image's own DEFAULT gpuMode, not whatever the user has live-selected in the form.
// `isStale`, if given, is checked right after the API calls resolve (before touching the DOM)
// so a caller whose own selection can change while this is in flight (the new-instance dialog's
// image picker) can bail out instead of applying a now-outdated result.
async function updateEncodeSelect({ select, optHwenc, optNvenc, status, imageId, hwEncCapable, gpuMode, isStale }) {
  const setStatus = (text, tone) => {
    status.hidden = !text;
    status.className = tone || 'muted';
    status.textContent = text || '';
  };
  if (!imageId || !hwEncCapable) {
    optHwenc.hidden = true;
    optNvenc.hidden = true;
    select.value = '';
    select.disabled = true;
    setStatus(imageId ? t('new.encodeNoImage') : '', 'muted');
    return;
  }
  select.disabled = false;
  setStatus(t('new.hwencChecking'), 'muted');
  let hwenc;
  let nvenc;
  try {
    [hwenc, nvenc] = await Promise.all([
      api(`/modules/hwenc?imageId=${encodeURIComponent(imageId)}`),
      api(`/modules/nvenc?imageId=${encodeURIComponent(imageId)}`),
    ]);
  } catch (e) {
    setStatus(t('common.error', { msg: e.message }), 'fail-text');
    return;
  }
  if (isStale && isStale()) return;

  optHwenc.hidden = !hwenc.hostCompatible;
  optNvenc.hidden = !nvenc.hostCompatible;
  optHwenc.disabled = optHwenc.hidden || !hwenc.compatibleCon.gpuMode.includes(gpuMode);
  optNvenc.disabled = optNvenc.hidden || !nvenc.compatibleCon.gpuMode.includes(gpuMode);
  if ((select.value === 'hwenc' && optHwenc.disabled) || (select.value === 'nvenc' && optNvenc.disabled)) {
    select.value = '';
  }

  if (optHwenc.hidden && optNvenc.hidden) {
    setStatus(t('new.encodeNoVendor'), 'muted');
  } else if (!optHwenc.hidden && optHwenc.disabled) {
    setStatus(t('new.hwencNeedsHost'), 'warn-text');
  } else if (!optNvenc.hidden && optNvenc.disabled) {
    setStatus(t('new.nvencNeedsGuest'), 'warn-text');
  } else if (!optHwenc.hidden && !optHwenc.disabled && hwenc.encodeBackendWarning) {
    // Known risky backend/GPU combination (hwAccel.encodeBackendRisk, symmetric: ffmpeg on
    // Polaris, legacy on Intel) -- shown, never blocked (same "warns, does not gate" philosophy
    // as docs/KNOWN-COMBINATIONS.md). The option stays enabled and selectable.
    setStatus(hwenc.encodeBackendWarning, 'warn-text');
  } else {
    setStatus(t('new.hwencOk', { vendor: hwenc.hostGpuVendor || nvenc.hostGpuVendor || '?' }), 'ok-text');
  }
}
async function refreshEncodeOption() {
  const img = imagesById[$('#image-select').value];
  if (!img) {
    await updateEncodeSelect({
      select: $('#select-encode'), optHwenc: $('#opt-encode-hwenc'), optNvenc: $('#opt-encode-nvenc'),
      status: $('#encode-status'), imageId: null, hwEncCapable: false, gpuMode: null,
    });
    return;
  }
  const effectiveGpuMode = $('#new-instance-form').gpuMode.value || img.gpuMode;
  await updateEncodeSelect({
    select: $('#select-encode'), optHwenc: $('#opt-encode-hwenc'), optNvenc: $('#opt-encode-nvenc'),
    status: $('#encode-status'), imageId: img.id, hwEncCapable: img.hwEncCapable, gpuMode: effectiveGpuMode,
    isStale: () => imagesById[$('#image-select').value] !== img,
  });
}
// nvenc + venus3d together is a known-broken combination (01/11/2026: crashed the Android
// guest's own system_server under load, root cause not yet found) -- not blocked (an instance
// dedicated to diagnosing it is a legitimate reason to pick it anyway, same reasoning as the
// venus3d-without-host warning), just flagged loudly whenever both are selected together.
function refreshNvencVenus3dWarn() {
  const warn = $('#nvenc-venus3d-warn');
  warn.hidden = !($('#select-encode').value === 'nvenc' && $('#chk-venus3d').checked);
}
async function refreshHwencOption() {
  await Promise.all([refreshEncodeOption(), refreshHwAccelOption('hwdec'), refreshHwAccelOption('venus3d')]);
  refreshNvencVenus3dWarn();
}
$('#image-select').addEventListener('change', refreshHwencOption);
$('#new-instance-form').gpuMode.addEventListener('change', refreshHwencOption);
$('#chk-venus3d').addEventListener('change', () => { updateVenus3dStatus(); refreshNvencVenus3dWarn(); });
$('#select-encode').addEventListener('change', refreshNvencVenus3dWarn);
// #70: warn (to the admin picking it) when the choice is the root-equivalent path.
$('#new-instance-form').unprivileged.addEventListener('change', (e) => {
  $('#new-instance-sandbox-warn').hidden = e.target.value !== 'privileged';
});

// Checked ids survive a re-render of #user-modules-list (see loadUserModules below) -- cleared
// only when a creation actually succeeds (createInstance's success path), not on every dialog
// close, so a retry after an unrelated error keeps the selection the user already made.
const checkedUserModuleIds = new Set();

// User modules (stage 7, see moduleRunner.js/moduleScheduler.js) are a separate category from the
// generic per-instance capabilities above (hwenc/gapps/arm) -- they automate ONE specific
// game/situation (CIFI today), not a capability any instance might want, so they get their own
// fieldset instead of being flat-listed next to the others (explicit feedback from the user,
// 22/10/2026). Discovered dynamically from the real module catalog (filtered by etapa including 7)
// instead of hardcoding "cifi" by name, so a future second one shows up here with no frontend change.
async function loadUserModules() {
  const box = $('#user-modules-list');
  box.textContent = t('common.loading');
  try {
    const modules = (await api('/modules')).filter((m) => Array.isArray(m.etapa) && m.etapa.includes(7));
    if (modules.length === 0) {
      box.innerHTML = `<span class="muted">${t('new.noUserModules')}</span>`;
      return;
    }
    // Re-checks whatever was already ticked before this re-render (checkedUserModuleIds, updated
    // on every change below) -- without this, reopening the dialog (e.g. to retry after an
    // unrelated error on a previous attempt) silently drops the selection back to nothing, with
    // no visual cue that it happened. Found for real 22/10/2026: a user retried after an
    // unrelated hwenc-artifacts error and the instance was created without CIFI, which they had
    // ticked on the earlier attempt.
    box.innerHTML = modules.map((m) => `
      <label class="contract-checkbox">
        <input type="checkbox" class="user-module-chk" data-id="${m.id}" ${checkedUserModuleIds.has(m.id) ? 'checked' : ''} />
        <span>${loc(m, 'nombre')}</span>
      </label>
    `).join('');
    for (const chk of box.querySelectorAll('.user-module-chk')) {
      chk.addEventListener('change', () => {
        if (chk.checked) checkedUserModuleIds.add(chk.dataset.id);
        else checkedUserModuleIds.delete(chk.dataset.id);
      });
    }
  } catch (e) {
    box.innerHTML = `<span class="fail-text">${t('common.error', { msg: e.message })}</span>`;
  }
}

$('#btn-new-instance').addEventListener('click', async () => {
  const select = $('#image-select');
  select.innerHTML = `<option>${t('common.loading')}</option>`;
  try {
    const images = await api('/images');
    imagesById = Object.fromEntries(images.map((i) => [i.id, i]));
    select.innerHTML = images
      .map((img) => {
        const tier = img.soporte === 'oficial' ? t('image.official') : t('image.community');
        const notPresent = img.present ? '' : t('image.notPresent');
        return `<option value="${img.id}" ${img.present ? '' : 'disabled'} title="${loc(img, 'notaSoporte') || ''}">${loc(img, 'label')} — ${tier}${notPresent}</option>`;
      })
      .join('');
    // Found live (15/11/2026): with no explicit selection the browser just lands on whichever
    // <option> is FIRST in images.json's own order (android-11-official, there only for HIDL
    // hwenc evaluation, community support, no Opus audio) -- not a deliberate default, just an
    // accident of list order. Default to the "oficial" tier instead (android-15-official today),
    // by that flag rather than a hardcoded id, so this keeps pointing at whichever image earns
    // that tier if it ever changes. Falls back to the first present image if somehow none is
    // "oficial" yet (e.g. a fresh host that hasn't pulled it).
    const preferred = images.find((img) => img.soporte === 'oficial' && img.present) || images.find((img) => img.present);
    if (preferred) select.value = preferred.id;
  } catch (e) {
    select.innerHTML = `<option>${t('common.error', { msg: e.message })}</option>`;
  }
  $('#chk-gapps').checked = false;
  $('#chk-arm').checked = false;
  $('#chk-aurora-store').checked = false;
  $('#select-encode').value = '';
  $('#chk-hwdec').checked = false;
  $('#chk-venus3d').checked = false;
  venus3dNudged = false;
  $('#chk-wifi-interno').checked = false;
  // #70 sandbox field: admin-only (oscuridad for operator/viewer -- they never see the privileged
  // concept). Reset to the no-op 'default' and hide its warning each open.
  const sandboxFs = $('#new-instance-sandbox');
  const sandboxSel = $('#new-instance-form').unprivileged;
  if (sandboxFs && sandboxSel) {
    sandboxFs.hidden = !AuthUi.isAdmin();
    sandboxSel.value = 'default';
    $('#new-instance-sandbox-warn').hidden = true;
  }
  resetGappsStatus();
  dialog.showModal();
  refreshHwencOption();
  loadUserModules();
});
$('#btn-cancel-new-instance').addEventListener('click', () => dialog.close());

// Phase 4 gate: if the backend answers 428 with the pending manifests
// (see moduleGate.js), it shows the generic contract modal(s) before
// retrying -- the backend never creates the instance without that acceptance.
async function createInstance(name, imageId, form, modules, display) {
  try {
    await api('/instances', { method: 'POST', body: JSON.stringify({ name, imageId, modules, ...display }) });
    dialog.close();
    form.reset();
    resetGappsStatus();
    checkedUserModuleIds.clear();
    await loadInstances();
  } catch (err) {
    if (err.status === 428 && err.modules) {
      let allAccepted;
      try {
        allAccepted = await Contracts.ensureAccepted(err.modules);
      } catch (acceptErr) {
        alert(acceptErr.message);
        return;
      }
      if (allAccepted) {
        await createInstance(name, imageId, form, modules, display);
      }
      return;
    }
    alert(err.message);
  }
}

$('#new-instance-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const name = normalizeInstanceName(form.name.value);
  const imageId = form.imageId.value;
  // The list is explicit: what is not ticked/selected is not installed (that is how hwenc/nvenc
  // is opted out of). form.encode.value is '' (none), 'hwenc', or 'nvenc' -- the two encode
  // mechanisms are mutually exclusive, never both pushed.
  const modules = [];
  if (form.encode.value) modules.push(form.encode.value);
  if (form.hwdec.checked) modules.push('hwdec');
  if (form.venus3d.checked) modules.push('venus3d');
  if (form.gapps.checked) modules.push('gapps');
  if (form.arm.checked) modules.push('arm-translation');
  if (form.auroraStore.checked) modules.push('aurora-store');
  if (form.wifiInterno.checked) modules.push('wifi-interno');
  for (const chk of $$('.user-module-chk')) if (chk.checked) modules.push(chk.dataset.id);
  const display = {
    width: Number(form.width.value), height: Number(form.height.value), dpi: Number(form.dpi.value), fps: Number(form.fps.value),
  };
  // Empty = no limit (the backend's own default, see instanceParams.parseResources) -- only sent
  // when the user actually typed something.
  if (form.memoryMb.value) display.memoryMb = Number(form.memoryMb.value);
  if (form.swapMb.value && Number(form.swapMb.value) > 0) display.swapMb = Number(form.swapMb.value);
  // #85: empty = the backend default (2000ms, see instanceParams.parseKillTimeoutMs).
  if (form.killTimeoutMs.value) display.killTimeoutMs = Number(form.killTimeoutMs.value);
  if (form.cpusetCpus.value) display.cpusetCpus = form.cpusetCpus.value;
  // Empty option = the image's own default, same as never sending it (see instanceParams.parseGpuMode).
  if (form.gpuMode.value) display.gpuMode = form.gpuMode.value;
  // #70 sandbox mode (admin-only field). The three literal words map 1:1 to the backend tri-state;
  // 'default' means "defer to the forge-wide setting" and is the no-op the field defaults to, so a
  // non-admin (whose fieldset is hidden) always sends 'default'. parseMode rejects anything else.
  if (form.unprivileged) display.unprivileged = form.unprivileged.value;
  // Empty = auto-allocated (portAllocator.nextPort()), same as never sending it.
  if (form.adbPort.value) display.adbPort = Number(form.adbPort.value);
  await createInstance(name, imageId, form, modules, display);
});

wireLivePortCheck($('#new-instance-adb-port'), $('#new-instance-adb-port-warn'), async (value) => {
  if (!value) return null; // empty = auto-assigned, nothing to check yet
  const status = await api(`/instances/adb-port-check?port=${encodeURIComponent(value)}`);
  if (status.free) return null;
  return status.usedBy === 'host'
    ? t('instances.adbPort.inUseHost')
    : t('instances.adbPort.inUseInstance', { name: status.usedBy.slice('instance:'.length) });
});

// Options whose files the user provides (GApps, ARM translation): when one is ticked, the backend
// verifies the files right away (the same verification the module does when injecting) so a missing
// folder is known before the contract is shown, not after.
function fileModuleOption({
  chk, status, endpoint, label,
}) {
  const reset = () => { status.hidden = true; status.textContent = ''; };
  chk.addEventListener('change', async () => {
    if (!chk.checked) { reset(); return; }
    status.hidden = false;
    status.className = 'muted';
    status.textContent = t('new.filesChecking', { what: label });
    try {
      const st = await api(endpoint);
      if (!chk.checked) return; // it was unticked while checking
      if (st.ok) {
        status.className = st.supported ? 'ok-text' : 'warn-text';
        status.textContent = t('new.filesOk', { pkg: st.packageId || label, n: st.files })
          + (st.supported ? '' : t('new.filesUnsupported'));
      } else {
        status.className = 'fail-text';
        status.textContent = t('new.filesMissing', { what: label, msg: st.message });
      }
    } catch (e) {
      status.className = 'fail-text';
      status.textContent = t('common.error', { msg: e.message });
    }
  });
  return reset;
}
const resetGapps = fileModuleOption({
  chk: $('#chk-gapps'), status: $('#gapps-status'), endpoint: '/modules/gapps/status', label: 'GApps',
});
const resetArm = fileModuleOption({
  chk: $('#chk-arm'), status: $('#arm-status'), endpoint: '/modules/arm-translation/status', label: 'ARM translation',
});
function resetGappsStatus() { resetGapps(); resetArm(); }

// Language: static texts are applied from the I18n table; dynamic views are re-rendered on change.
const langBtn = $('#btn-lang');
// Shows the CURRENT language, not the one clicking it switches to -- the
// opposite convention (showing the destination) read as confusing in
// practice: a user sees Spanish content + a button labeled "EN" and reads it
// as "currently in English", not "click to switch to English".
function syncLangButton() { langBtn.textContent = I18n.lang.toUpperCase(); }
langBtn.addEventListener('click', () => I18n.setLang(I18n.lang === 'es' ? 'en' : 'es'));
document.addEventListener('langchange', () => {
  syncLangButton();
  switchTab(currentTab);
});
I18n.apply();
syncLangButton();

// Header menu and dropdowns: close on a click anywhere outside them, or on Escape.
const headerMenu = $('#header-menu');
document.addEventListener('click', (e) => {
  $$('details.header-menu[open], details.dropdown[open]').forEach((d) => { if (!d.contains(e.target)) d.open = false; });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $$('details.header-menu[open], details.dropdown[open]').forEach((d) => { d.open = false; });
});
$('#btn-menu-help').addEventListener('click', () => { headerMenu.open = false; switchTab('help'); });

// Everything below waits on AuthUi.ready (docs/ROADMAP.md Phase 7): in "none" mode it resolves
// immediately with the fixed admin bypass user, so this changes nothing from before Phase 7; in
// "local"/"oidc" mode it only resolves once there is an actual logged-in user, so nothing here
// ever races a still-open login dialog.
AuthUi.ready.then(() => {
  AuthUi.renderHeaderChrome();
  // "Hides/disables rather than only failing after the fact" (docs/ROADMAP.md Phase 7's own
  // wording) -- a viewer/operator without "create" never sees the button at all, and Settings
  // (which only admin can write) is dropped from the nav entirely rather than shown read-only
  // for a feature nobody but admin has any use for.
  $('#btn-new-instance').hidden = !AuthUi.can('create');
  $('.tab-btn[data-tab="settings"]').hidden = !AuthUi.canManageSettings();
  syncNav(); // the sub-tab rows depend on what this user can see, known only now

  loadHostCoreCount();
  loadInstalledVersion();
  // The ADB host first, so the very first render already shows the right instance addresses.
  loadClientSettings().finally(() => loadInstances());

  // The state of an instance changes by itself (it boots, it crashes, someone uses adb/docker): refresh
  // every few seconds while the Instances tab is the one on screen. It does not run while a dialog is
  // open, while a resources or display edit panel is open (same reasoning -- it rebuilds the whole
  // table from the server's last-known values, which would silently wipe out whatever the user
  // already typed/checked there before they got to click Apply; found for real, 22/10/2026) nor
  // when the browser tab is hidden.
  //
  // #57: an open edit panel no longer stops the refresh: the instances' own rows keep updating
  // around it (keepEditRows), so the Start / Stop / Restart buttons follow the state. And a panel
  // or a rename that is no longer on screen (another view mode, filtered out, instance gone) is
  // forgotten instead of pausing the refresh until the page is reloaded.
  setInterval(() => {
    const onInstances = currentTab === 'instances' && !$('#tab-instances details.dropdown[open]');
    const dialogOpen = $$('dialog').some((d) => d.open);
    if (!onInstances || dialogOpen || document.hidden) return;
    forgetPanelsNotOnScreen();
    if (openRenameId !== null) return; // typing a new name in the instance's own row
    const panelOpen = [openNoRestartId, openRestartId, openOwnersId, openStorageId, openAdbAccessId].some((id) => id !== null);
    loadInstances({ silent: true, keepEditRows: panelOpen });
  }, 4000);
});
