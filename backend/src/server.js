const net = require('net');
const fs = require('fs');
const express = require('express');
const path = require('path');
// First, so the persistent log (lib/logFile.js) also gets what the requires below print.
require('./lib/logFile').install();
// 1.0.1: backend/data holds secrets (session key, password hashes, OIDC client secrets) and is a
// bind mount on the host -- make it owner-only before anything reads or writes it. Installs that
// predate this had it world-readable; see lib/jsonFileStore.js and docs/SECURITY-MODEL.md.
{
  const changed = require('./lib/jsonFileStore').tightenDataDir(path.join(__dirname, '..', 'data'));
  if (changed.length) console.log(`[data] restricted permissions of ${changed.length} path(s) in backend/data to owner-only`);
}
{
  const backupDir = require('./lib/settings').get().backupDir;
  const n = require('./lib/backup').tightenBackups(backupDir);
  if (n) console.log(`[backup] restricted permissions of ${n} backup file(s) in ${backupDir} to owner-only`);
}
// #66: remember the newest version that used this data (Doctor warns when an older one runs on it).
{
  const dv = require('./lib/dataVersion');
  dv.record();
  const newer = dv.newerThanCurrent();
  if (newer) console.log(`[data] this data was already used by redroid-forge ${newer}, newer than this ${dv.CURRENT}`);
}
// #58: decide once whether this install keeps the legacy loopback trust (existing install: yes,
// with a Doctor warning; new install: no). Before auth.js is loaded, which reads it.
require('./lib/loopbackTrust').initDefault();
// #59: same transition for the framing policy (existing install: any site, with a Doctor warning).
require('./lib/frameAncestors').initDefault();
const auth = require('./lib/auth');

// Every host in the fleet has a global-scope IPv6 address from Tailscale (the ULA
// fd7a:115c:a1e0::/48) -- that makes Node's fetch() race real public IPv6 addresses too (Happy
// Eyeballs) whenever it looks up a dual-stack external host (e.g. aurora-store's module fetching
// its pinned APK from f-droid.org), even though that IPv6 cannot actually reach the public
// internet (Tailscale-only). Node's default per-attempt timeout (250ms) is shorter than the real
// RTT to many external hosts from here, so the real, working IPv4 address gets abandoned as
// "timed out" before it has a chance to answer -- confirmed live, 01/11/2026 (intermittent
// "fetch failed" installing aurora-store on a fresh host, root-caused with `node -e` reproducing
// AggregateError ETIMEDOUT on every IPv4 candidate within ~830ms while IPv6 failed instantly with
// ENETUNREACH). Raising the budget fixes it without needing Happy Eyeballs off entirely.
net.setDefaultAutoSelectFamilyAttemptTimeout(1500);

const app = express();
// #59: who may show this UI inside a frame (clickjacking) -- on every response, pages included.
app.use(require('./lib/frameAncestors').middleware());
app.use(express.json());

// Recolors the tab icon per deployment (15/11/2026, "para que por el icono sepa cual ambiente
// queda") -- desa and prod are separate checkouts of the SAME repo (prod only ever updates from
// a git tag, see the project's own versioning convention), so hand-editing favicon.svg itself
// would just get overwritten by the next prod update instead of staying different. Reading the
// color from an env var (set per host in THAT host's own .env, same convention as
// REDROID_HWENC_VERSION etc.) means the color travels with the deployment, not the code -- a
// prod that never sets this var keeps today's blue with zero action needed on its side. Must be
// registered before express.static below so it intercepts the /favicon.svg request instead of
// falling through to the static file on disk.
const FAVICON_SVG = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'favicon.svg'), 'utf-8');
// Since 1.0.0-beta.12 the icon is the anvil logo and only the phone's SCREEN takes this color
// (the logo's ember orange when the var is unset), so the shape stays the project's own on every
// deployment. Only a plain #rgb/#rrggbb is accepted -- it goes straight into the SVG.
const SCREEN_RE = /(<rect class="screen"[^>]*fill=")[^"]*(")/;
app.get('/favicon.svg', (req, res) => {
  const color = process.env.REDROID_FORGE_ICON_COLOR;
  const svg = color && /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(color) ? FAVICON_SVG.replace(SCREEN_RE, `$1${color}$2`) : FAVICON_SVG;
  res.type('image/svg+xml').send(svg);
});

app.use(express.static(path.join(__dirname, '..', '..', 'frontend')));
// The local scrcpy launcher's files (1.0.0-beta.5), downloadable without logging in -- they are the
// same files the public repo has, nothing instance-specific. See docs/HOWTO.md.
app.use('/launcher', express.static(path.join(__dirname, '..', '..', 'launcher')));

// Sets req.user on every request (the always-admin bypass user in "none" mode, or whoever the
// session cookie says in "local"/"oidc") -- runs before anything else so /api/auth/me can
// answer "not logged in" instead of being gated out by requireAuth itself (docs/ROADMAP.md
// Phase 7). /api/auth/* stays reachable with no login required (it IS the login surface); every
// other /api/* route requires one, in whichever mode is active (a no-op check in "none" mode).
app.use(auth.attachUser);
// Cross-site request protection for every state-changing /api call, login included (1.0.0-beta.7,
// see lib/originCheck.js). WebSocket upgrades check it in their own handlers.
app.use('/api', require('./lib/originCheck').middleware);
app.use('/api/auth', require('./routes/auth'));
app.use('/api', auth.requireAuth);

app.use('/api/instances', require('./routes/instances'));
app.use('/api/doctor', require('./routes/doctor'));
app.use('/api/images', require('./routes/images'));
app.use('/api/modules', require('./routes/modules'));
app.use('/api/db', require('./routes/db'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/quotas', require('./routes/quotas'));
app.use('/api/backups', require('./routes/backups'));
app.use('/api/network', require('./routes/network'));
app.use('/api/version', require('./routes/version'));
app.use('/api/scrcpy-launcher', require('./routes/scrcpyLauncher'));
app.use('/api/api-tokens', require('./routes/apiTokens'));
app.use('/api/self-update', require('./routes/selfUpdate'));
app.use('/api/events', require('./routes/events'));

if (auth.LOCAL_ENABLED) require('./lib/userStore').ensureBootstrapAdmin();

const PORT = process.env.PORT || 8080;
// This app's own API/UI can create/delete/operate every instance (and, once Phase 7's
// `local`/`oidc` auth is on, manage every account), so whoever can reach it is able to do all of
// that -- the same reasoning as each instance's own ADB port (dockerRuntime.create's
// `bindHosts`), just for a much bigger surface. `network_mode: host` in docker-compose.yml means
// the bind addresses below are the real host's, not a container-internal one. Which addresses to
// listen on, and how a later change to that setting is applied without a manual restart, now
// lives in lib/httpListeners.js (routes/settings.js calls its restart() once appBindHosts
// actually changes).
require('./lib/httpListeners').listen(app, PORT);
// #50: instances dedicated to one app get their cache cleaned while that app is on screen.
require('./lib/dedicatedApp').start();
// #49: crashes and unexpected app closures, read from every running instance.
require('./lib/appEvents').start({
  instances: () => require('./lib/store').readAll(),
  isRunning: (inst) => require('./lib/dockerRuntime').isRunning(inst.containerId),
});
// WS upgrade for the scrcpy viewer (Hito 2 of the web viewer work) -- registered AFTER listen()
// starts creating the real http.Server(s), but httpListeners.onUpgrade's own comment is what
// actually makes the order not matter here.
require('./routes/viewer').registerUpgrade();
// WS upgrade for the "expanded viewer" viewer (real scrcpy video+audio+input, Hitos 3+4) -- a separate
// onUpgrade handler/path (/viewer/full, not /viewer), see routes/viewerExpanded.js's own comment.
require('./routes/viewerExpanded').registerUpgrade();
// Checks (never applies) whether a newer combinations database exists: on
// open and once a day. Can be turned off with REDROID_FORGE_DB_CHECK=0.
require('./lib/knownDbUpdate').startScheduler();
// Probe once whether we are behind the #71 filtering proxy (the "wall"). Derived, not configured;
// when true the forge is the unprivileged posture (unprivilegedLifecycle forces it). Fire-and-cache:
// the result is a fact about the deployment, not something that changes at runtime (forgeMode.js).
require('./lib/forgeMode').detect().then((walled) => {
  console.log(`[forge-mode] ${walled ? 'walled (behind the filtering proxy): unprivileged-only' : 'direct docker socket: privileged instances allowed'}`);
}).catch(() => { /* probe failure -> treat as not walled; the proxy, if any, still enforces */ });

// Port-knocking daemon (docs/ROADMAP.md Phase 9) -- idle until an instance actually opts an
// interface into knockRequiredHosts; see lib/fwknop.js for why this is safe to always run.
require('./lib/fwknop').start();
// #1.6.9: (re)assert the forge->instance firewall on the isolated bridge (helper-enforced), and arm
// the slow periodic re-assert. No-op when no isolated network is configured (legacy/privileged).
require('./lib/instanceIsolationClient').start();

// Android overwrites host kernel settings (/proc/sys) when a privileged instance boots: put the
// host's own values back every minute (lib/hostSysctl.js; REDROID_FORGE_HOST_SYSCTL_GUARD=0 = off).
require('./lib/hostSysctl').start();
// A firewall rule for the "Test local scrcpy" port left behind by a process that died mid-test.
require('./lib/scrcpyLauncherTest').getShared().removeLeftoverRule().catch(() => {});
// Instances that kept running across this app's restart get their VA-API daemon and watchdogs
// back (see reattachRunningInstances' own comment). Not awaited: the HTTP server is already up.
require('./routes/instances').reattachRunningInstances().catch((e) => console.warn('reattachRunningInstances:', e.message));
// ...and from now on, any start of an instance's container that this app did not ask for is
// reconciled live (lib/externalStartWatcher.js).
require('./lib/externalStartWatcher').start(require('./routes/instances').handleExternalStart);
// An Android that restarts on its own inside a running container (system_server died) gets the
// whole instance restarted, so everything set up at start comes back (lib/androidRestartWatch.js).
require('./routes/instances').startAndroidRestartWatch();
require('./routes/instances').startInstanceHealthWatch();
require('./routes/instances').startVideoSessionTracker();
require('./routes/instances').startMemoryGuard(); // #129 follow-up: host-side per-instance memory guard (walled only)
require('./routes/instances').applyVideoHeadroom().catch((e) => console.warn(`[videoMemory] ${e.message}`));

// Last safety net: a bug in a single request cannot bring down the whole process
// (and with it the management of ALL the running instances).
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));
process.on('uncaughtException', (err) => console.error('uncaughtException:', err));

// This container runs with `pid: host` (docker-compose.yml): there is no PID namespace to
// clean up the fwknopd child on container stop the way there would be in a normal container,
// an unreaped child just becomes a REAL orphaned process on the host. `docker stop`/`compose
// down` sends SIGTERM to this process specifically (the one Docker actually exec'd), not to
// PID 1 -- explicitly killing the child here is what makes shutdown actually clean instead of
// leaking an fwknopd that outlives its container (lib/fwknop.js's own start() also guards
// against that leftover on the NEXT start, but better to not rely on that every time).
function shutdown() {
  require('./lib/fwknop').stop();
  require('./lib/instanceIsolationClient').stop();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
