// Auth gate + login UI (docs/ROADMAP.md Phase 7). Loaded before app.js -- app.js's own init
// sequence awaits `AuthUi.ready` before calling loadInstances()/loadHostCoreCount(), so nothing
// tries to hit the API while a login is still pending. `capabilities`/`canManageSettings` are
// computed server-side (GET /api/auth/me, see routes/auth.js) and just read here -- the role ->
// capability table lives in exactly one place, backend/src/lib/permissions.js, never
// re-implemented in this file.

const AuthUi = (() => {
  let state = { authMode: 'none', user: null, capabilities: [], canManageSettings: false };

  function can(capability) { return state.capabilities.includes(capability); }
  function isAdmin() { return !!state.user && state.user.role === 'admin'; }
  function currentUser() { return state.user; }
  function authMode() { return state.authMode; }
  function localEnabled() { return state.authMode === 'local' || state.authMode === 'both'; }
  function canManageSettingsFn() { return state.canManageSettings; }

  async function fetchMe() {
    const res = await fetch('/api/auth/me', { headers: { 'Content-Type': 'application/json' } });
    return res.json();
  }

  // Escape must not dismiss this one -- nothing behind it works yet (app.js's whole boot
  // sequence is still waiting on AuthUi.ready), so closing it would just leave a blank app.
  document.querySelector('#login-dialog').addEventListener('cancel', (e) => e.preventDefault());

  // Multi-provider (docs/ROADMAP.md Phase 7, redesigned 25/10/2026): one "Log in with X" link
  // per entry in GET /api/auth/oidc/login-options (public, no login needed) -- the person picks
  // which configured trust source to use. That endpoint is origin-aware: OIDC always redirects
  // back to REDROID_FORGE_OIDC_REDIRECT_BASE_URL, so if this page was reached on a different
  // origin it returns no providers and `wrongOrigin: true`, and we show a neutral notice instead
  // of buttons that would yank the person to another URL. The notice never names the correct URL
  // (the server only sends a boolean), so a visitor on the wrong origin learns nothing about it.
  // Re-fetched every time the dialog opens: cheap, and avoids a stale list from an earlier load.
  async function renderOidcProviders() {
    const container = document.querySelector('#login-oidc-providers');
    const wrongOriginNote = document.querySelector('#login-oidc-wrong-origin');
    container.innerHTML = '';
    wrongOriginNote.hidden = true;
    let providers = [];
    let wrongOrigin = false;
    try {
      const res = await fetch('/api/auth/oidc/login-options');
      const data = await res.json();
      providers = data.providers || [];
      wrongOrigin = !!data.wrongOrigin;
    } catch {
      // leave it empty -- the dialog still opens; a network hiccup here is not worth an error state.
    }
    for (const p of providers) {
      const a = document.createElement('a');
      a.href = `/api/auth/oidc/${encodeURIComponent(p.id)}/login`;
      a.className = 'link-btn';
      a.textContent = I18n.t('auth.loginWithProvider', { provider: p.label });
      container.appendChild(a);
    }
    wrongOriginNote.hidden = !wrongOrigin;
  }

  function showLoginDialog() {
    const dialog = document.querySelector('#login-dialog');
    const localForm = document.querySelector('#login-form-local');
    const oidcBlock = document.querySelector('#login-oidc');
    // "both" (26/10/2026): show BOTH at once, not either/or -- a person picks whichever login
    // method applies to them, same screen.
    const showLocal = state.authMode === 'local' || state.authMode === 'both';
    const showOidc = state.authMode === 'oidc' || state.authMode === 'both';
    localForm.hidden = !showLocal;
    oidcBlock.hidden = !showOidc;
    if (showOidc) renderOidcProviders();
    if (!dialog.open) dialog.showModal();
  }

  function hideLoginDialog() {
    const dialog = document.querySelector('#login-dialog');
    if (dialog.open) dialog.close();
  }

  // Resolves once there is either a logged-in user or auth is "none" -- the one thing app.js's
  // boot sequence waits on before touching the rest of the API.
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });

  async function refreshAndGate() {
    state = await fetchMe();
    if (state.authMode !== 'none' && !state.user) {
      showLoginDialog();
      return false;
    }
    hideLoginDialog();
    readyResolve(state);
    return true;
  }

  function wireLoginForm() {
    const form = document.querySelector('#login-form-local');
    const errorEl = document.querySelector('#login-error');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorEl.hidden = true;
      const fd = new FormData(form);
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: fd.get('username'), password: fd.get('password') }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        form.reset();
        const ok = await refreshAndGate();
        if (ok) window.location.reload(); // simplest way to re-run app.js's whole boot sequence fresh
      } catch (err) {
        errorEl.hidden = false;
        errorEl.textContent = err.message;
      }
    });
  }

  function wireLogoutButton() {
    document.querySelector('#btn-logout').addEventListener('click', async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      window.location.reload();
    });
    // 1.0.0-beta.8: every session of this account, on every device (a lost phone, a shared PC).
    document.querySelector('#btn-logout-all').addEventListener('click', async () => {
      if (!window.confirm(I18n.t('auth.logoutAllConfirm'))) return;
      await fetch('/api/auth/logout-all', { method: 'POST' });
      window.location.reload();
    });
  }

  // Header chrome (username/role, logout button, Identities nav tab) -- only meaningful once
  // `ready` has resolved, called from app.js's own boot sequence rather than here, so it runs
  // after I18n.apply() (the labels need translated text already applied once).
  function renderHeaderChrome() {
    const info = document.querySelector('#current-user-info');
    const logoutBtn = document.querySelector('#btn-logout');
    const logoutAllBtn = document.querySelector('#btn-logout-all');
    const identitiesNavBtn = document.querySelector('#nav-identities-btn');
    // The header menu's own button shows who is logged in (1.0.0-beta.12), "Menu" when nobody is.
    document.querySelector('#header-menu-label').textContent = state.user && state.authMode !== 'none'
      ? (state.user.username || state.user.id) : I18n.t('menu.label');
    if (state.authMode === 'none') {
      info.hidden = true;
      logoutBtn.hidden = true;
      logoutAllBtn.hidden = true;
    } else {
      info.hidden = false;
      info.textContent = `${state.user.username || state.user.id} (${state.user.role})`;
      logoutBtn.hidden = false;
      logoutAllBtn.hidden = false;
    }
    // One unified "Identities" tab (26/10/2026) covers local accounts and OIDC identities alike
    // -- see routes/auth.js's GET /identities. Shown to any admin, in ANY mode including "none"
    // (26/10/2026, setup wizard): "none" mode synthesizes a role:'admin' user with no real
    // session (see GET /api/auth/me), so isAdmin() is already true there -- this is also exactly
    // the audience the setup wizard (app.js's loadIdentities, rendered here instead of an
    // identity list while authMode is "none") needs to reach, since nobody else can turn
    // security on in the first place.
    // 1.0.0-beta.10: a non-admin gets the same tab as "My account" (link/unlink their own SSO
    // login, app.js renderMyAccount) -- without it a plain user could never link an account.
    identitiesNavBtn.hidden = !isAdmin() && !(state.authMode !== 'none' && state.user);
    identitiesNavBtn.dataset.i18n = isAdmin() ? 'nav.identities' : 'nav.myAccount';
    identitiesNavBtn.textContent = I18n.t(identitiesNavBtn.dataset.i18n);
  }

  wireLoginForm();
  wireLogoutButton();
  refreshAndGate();

  return {
    ready, can, isAdmin, currentUser, authMode, localEnabled, canManageSettings: canManageSettingsFn, renderHeaderChrome,
  };
})();
