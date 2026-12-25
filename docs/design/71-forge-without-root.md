# Design — #71 The forge itself without root-equivalent access

## Goal

Today the forge's own container is root on the host **by design**: Docker socket + `privileged`
+ `pid: host` + `network: host` (SECURITY-MODEL). So an admin in the web UI, or anyone who takes
over the forge process through a bug, is root on the machine. #71 moves the things that really need
root out of the forge into small, separate pieces that accept only a **closed list of operations**
and **re-validate** each one on their side. The forge then holds no root-equivalent access itself.

This is a milestone-sized issue; it ships as several pieces, in this order (the issue fixes the
order for the first one):

1. **Port knocking (fwknop) + the ADB firewall rules — FIRST** (this document's detail below).
2. **Docker through a filter** — the forge talks to Docker through a proxy that allows only what it
   does (create/start/stop/remove its own instance and helper containers) and checks what is
   created (no host paths/devices beyond what an instance needs).
3. **Kernel modules + network namespaces** — loading the known modules, moving the fake WiFi radios.
4. **Drop `privileged`, and `pid: host` / `network: host` where possible** from the forge container.
   This is the LAST step: it is only safe once every root operation above has a home outside the
   forge. Doing it earlier just breaks the forge.
5. **Doctor** shows whether each piece is installed and working.
6. **Rewrite SECURITY-MODEL.md (+ .es.md)**: what an admin of the forge can and cannot do on the host.

Each piece is independently shippable and leaves the forge working the whole way; dropping
`privileged` only happens at the end.

## The privileged helper is the broker **[DECIDED 2026-12-11]**

The pieces that need root are brokered by **one** privileged daemon — the `redroid-forge-helper`
that already exists for #70 (cgroup slice limits + AppArmor loading), extended, not a second root
daemon per piece. Rationale: the security win of #71 is "the FORGE is not root-equivalent", achieved
by putting its root operations behind a validating broker; whether that broker is one process or
several does not change the forge's privilege, and one daemon is less total root surface (one
systemd unit, one socket, one audited op dispatch). The issue's "a separate piece ... owns only its
own chain" is read as **separate from the forge** (the real goal): the helper owns only its own
fwknop chain and its own tagged `DOCKER-USER` rules, and never touches any other chain, port, or a
knock daemon the host already runs for something else (e.g. SSH). The helper keeps the same shape it
has today: a unix socket (`/run/redroid-forge/helper.sock`), newline-delimited JSON, a closed
dispatch where every op validates its own arguments, graceful degradation on the forge side
(`code: 'HELPER_UNAVAILABLE'`) so the forge still runs when the helper is down.

## Piece 1 — fwknop + ADB firewall

### What runs where today (the starting point)

`backend/src/lib/fwknop.js` runs INSIDE the forge and uses the container's `privileged` +
`network: host` + `pid: host` directly: it spawns and supervises `fwknopd` as a child process,
renders its config (with the SPA keys), and runs `iptables` against the `DOCKER-USER` chain —
persistent guard rules (DROP + ESTABLISHED per gated interface) and temporary ACCEPT rules after a
knock, each tagged with its own expiry and swept on restart. It also has two Doctor detectors
(`detectForeignFwknopd`, `detectBypassingRules`) and in-memory open-state for the UI. The module is
already written with an injectable `exec` everywhere, which is what makes moving the execution side
to the helper a re-wiring rather than a rewrite.

### Target shape

- **Shared, pure** (`backend/src/lib/fwknopFirewall.js`, new): everything with no I/O — the
  iptables rule-arg builders (`matchArgs`/ESTABLISHED/DROP/temp), config rendering
  (`renderAccessConf`/`renderFwknopdConf`), the `--comment` tag format + parser, and the
  **validators** the helper re-runs on every request (port ∈ the forge's ADB range, source address
  ∈ one of the host's interfaces, requested seconds ≤ a cap, host IP shape, container IP shape).
  Required by BOTH the helper (to act) and the forge (to pre-check before asking), the same way
  `instanceCgroup.js`'s pure functions are shared.
- **Helper side** (new ops in `helper/redroid-forge-helper.js`): the only place that runs `fwknopd`
  and touches `iptables`. Closed op surface, each re-validating against the pure validators:
  - `fwknopd-ensure` — (re)render config + (re)start the supervised `fwknopd`; owns the daemon
    handle, the `killStale` and `sweepStaleTempRules` logic, and the expiry timers (the helper is
    the long-lived root process, so restart-survival lives here, not in the forge).
  - `fw-require-knock { containerIp, hostIp, port }` / `fw-unrequire-knock` — the persistent guard
    pair in `DOCKER-USER`.
  - `fw-open-adb { containerIp, hostIp, port, sourceIp, seconds }` — knock + temporary ACCEPT rule
    + arm its expiry; returns the open-until state.
  - `fw-state { hostIp, port }` — advisory open/closed for the UI.
  - `fw-detect-foreign` / `fw-detect-bypassing { containerIp }` — for Doctor.
  Every op validates its own arguments again (never trusts the forge), only ever touches the
  project's own chain name + its own tagged rules, and refuses a port outside the forge's ADB range,
  an address that is not a host interface, or a window over the cap.
- **Forge side**: `fwknop.js` becomes a thin client that delegates to the helper (new methods on
  `forgeHelper.js`), keeping its current function names/signatures so the call sites
  (`routes/instances.js` adb-access + knock-hosts, `routes/settings.js` port-range hot-apply,
  `doctor.js`, `server.js` startup, `scrcpyLauncherTest.js`) change as little as possible. Graceful
  degradation: if the helper is down, knock-gating cannot be applied — the forge says so loudly
  (same spirit as the slice-limits warning) rather than silently leaving a port open or crashing.

### Consequences / expectations

- This piece does **not** let the forge drop `privileged` yet — Docker, kernel modules and netns
  still run in-forge. It removes the forge's direct `iptables`/`fwknopd` use, which is the
  prerequisite for the netns/Docker pieces and, eventually, step 4.
- `fwknopd` moves from a forge child process to a helper child process; the helper runs as root on
  the host (systemd), so it already has the real netns + `iptables` access `fwknopd` needs — the
  same reasoning the in-forge version relied on `network: host`, now without the forge having it.
- The SPA keys move under the helper's ownership (its config dir), not the forge's data dir.
- Doctor gains the helper's firewall status; the "foreign fwknopd" / "bypassing rules" detectors run
  on the helper and report through it.

### Piece 1 — status [DONE 2026-12-12]

Shipped on `feat/71-forge-without-root`: pure module `fwknopFirewall.js`, helper ops
(`fwknopd-ensure`/`fw-require-knock`/`fw-unrequire-knock`/`fw-open-adb`/`fw-state`/`fw-status`/
`fw-detect-foreign`/`fw-detect-bypassing`), the forge thin client, the pluggable `knockProvider`
(`builtin`/`none`/`external`), Settings UI + Doctor guidance. Live-verified end-to-end on server01
with `knockProvider=none` (server01 is "scenario 2": the host already runs fwknopd for SSH): the
helper's fw ops drove the real `DOCKER-USER` chain (guard pair + self-expiring tagged temp ACCEPT),
the helper re-validated and refused a port outside its own ADB range and a non-interface host IP,
and prod's guard pair was untouched throughout. Open question 1 resolved: keys/config live in the
helper's own persistent state dir (`helper/state/fwknop/`, gitignored). Open question 2 resolved:
keep the SPA knock as best-effort defense-in-depth under `builtin`; `none` skips it and the temp
ACCEPT rule is the gate.

## Piece 2 — Docker through a filter

### What runs where today (the starting point)

The forge talks to Docker through **dockerode** over `/var/run/docker.sock`, which is bind-mounted
into its container. The access is centralized in `backend/src/lib/dockerRuntime.js` (create, start,
stop, restart, remove, rename, kill, inspect, exec, logs, stats, update-resources, getArchive/
putArchive, pull, volume create/inspect/remove), with two more users: `selfUpdate.js` (runs a
self-update container) and `hwAccel.js`'s VA-API sidecar. The socket is the *full* Engine API with
no restriction: a bug in the forge, or an admin in the web UI, can create a container that mounts
`/` or re-mounts the docker socket, and can start/stop/exec **any** container on the host — prod's
other services, the dashboard, the other forge. That is the root-equivalence #71 removes.

Note two facts that shape the design:
- Forge containers carry **no ownership label** today, so nothing distinguishes "a container the
  forge made" from any other on the host. Adding one is a prerequisite.
- `selfUpdate.js` deliberately creates a `NetworkMode: host`, `AutoRemove` container with
  `/var/run/docker.sock` bind-mounted in — i.e. it hands a child full root. Under #71 that path
  re-grants exactly what we are removing and has to be brokered or redesigned (see below).

### Why a filtering proxy, not a helper op surface

Piece 1's ops are a natural fit for the helper's newline-JSON RPC: a handful of discrete,
non-streaming calls. Docker is not. The forge's Docker use is the broad Engine API **with
streaming** — `exec` (×43 call sites), `logs`, `attach`, `stats`, `getArchive`/`putArchive` — which
the line-delimited JSON socket cannot carry without reinventing HTTP hijacking and chunked streams
over it. So the broker for Docker is **HTTP-shaped**: a small **filtering Docker API proxy** that
owns the real `/var/run/docker.sock` and exposes a *restricted* unix socket that the forge's
dockerode points at instead (a one-line change: `socketPath`). The forge code barely moves; the
proxy does the policing.

**This bends the "one privileged broker" decision above.** That decision was made against piece 1's
RPC shape; Docker's streaming API is a different medium, and tunnelling it through the helper's JSON
socket would be a rewrite that loses streaming. So piece 2's broker is a **second** privileged
component — HTTP passthrough + validation — deployed alongside the helper (same host, its own
socket), not folded into it. The #71 goal is unchanged: the FORGE holds no unrestricted socket; what
root-equivalent Docker access remains lives behind a validating broker. **[NEEDS SIGN-OFF]**

### Target shape

A small proxy process (Node, in-repo, like the helper) with the real socket, exposing
`/run/redroid-forge/docker-proxy.sock` to the forge. It enforces two independent dimensions:

- **Ownership scoping.** The proxy stamps every container the forge creates with a label
  (`redroid-forge.owned=1`, plus a role: `instance` | `helper` | `vaapi` | `self-update`). Every
  *mutating or inspecting* op keyed by a container id (start/stop/restart/remove/kill/rename/update/
  exec/logs/archive/inspect/wait) is allowed **only** if that container bears the label. A compromised
  forge then cannot touch any container it did not itself create — prod's services, the dashboard,
  the other forge are all off-limits. Volumes and networks are scoped the same way (name prefix +
  label).
- **Create-spec validation.** On `POST /containers/create` the proxy parses the body and enforces an
  allowlist on `HostConfig`: `Binds`/`Mounts` sources must be under a known set of host-path prefixes
  (the forge data dir, the asset dir, render nodes, per-instance payload/volume dirs) — never
  `/var/run/docker.sock`, never `/` or other sensitive host paths; `Devices` must be within the
  instance set; `NetworkMode`/`PidMode`/`IpcMode`/`CapAdd`/`SecurityOpt` constrained. The label is
  injected by the proxy (the forge cannot create an unlabelled container to dodge scoping).

### The privileged-instance tension (depends on #70)

The spec allowlist is strongest for **unprivileged** instances (`instanceSandbox.js`): everything is
named explicitly, so the proxy can demand `Privileged:false`, the exact cap set, and the exact device
list. A **privileged** instance legitimately sets `Privileged:true` with broad binds, which the
proxy can only coarse-check (bind-prefix allowlist, no docker.sock, no `/`). Lean, consistent with
the #70 cartel philosophy: the proxy allows `Privileged:true` **only** for the exact instance shape
the forge produces, and Doctor notes that a privileged instance is outside what the proxy can fully
contain — one more reason the rollout default moves toward unprivileged. This piece does not force
that; it makes the privileged path the visibly weaker one.

### self-update

The socket-mounting self-update container (`selfUpdate.js`) is the one path that re-grants full root
and so cannot simply pass the proxy (the proxy forbids the docker.sock bind). Options:
1. **Broker it in the helper**: a closed `self-update` op (pull the tag, `compose up`) that the
   helper runs and re-validates (tag shape, project/service names) — no socket handed to a child.
2. Keep the container but have the **proxy** issue it a scoped, short-lived capability. More moving
   parts; weaker.
Lean: option 1 — it is the same broker pattern as the rest and keeps the socket off every child.

### Upgrade / migration (enabling the proxy on an existing deploy) [DONE 2026-12-12]

Docker labels are immutable, so a container created before the label existed cannot be relabelled
in place — it has to be recreated. To keep the upgrade non-disruptive:

- **Owner id** (`redroid-forge.owner`, from `REDROID_FORGE_ID`): dev and prod on one host both name
  instances `redroid-<name>` and both carry the owned label, so the proxy needs a per-forge id to
  tell them apart. Each forge's proxy (`REDROID_FORGE_DOCKER_PROXY_OWNER_ID`) accepts only its own
  id; a legacy container with no owner id is tolerated.
- **Name-compat** (`REDROID_FORGE_DOCKER_PROXY_NAME_PREFIXES`): a transition grant so legacy
  containers are not all 403'd at once. Safe because the proxy FORCES the label on everything it
  creates — an unlabelled forge-named container can only come from host-level action, already
  outside the threat model. On a multi-forge host the instance name (`redroid-<name>`) is NOT
  forge-distinctive, so name-compat there is broad; the forge still only acts on containers in its
  own store, so a (brief, admin-run) migration window is the exposure.
- **Migrator** (`lib/ownershipMigration.js`, `POST /instances/migrate-ownership`, the Settings
  "Finalise ownership labels" button, and `scripts/migrate-ownership-labels.sh`): recreates each
  instance whose container is not yet owned-by-label for this forge (preserving /data and
  running/stopped state), stamping the label via the normal create path. Idempotent. Name-compat is
  what lets the recreate's "remove the old (unlabelled) container" step through the proxy.

Lazy path (no action needed): an instance also gets the label whenever it is next recreated for any
other reason. Verified live on server01 against the real Docker daemon: forward, create-validation +
label forcing, owner-id isolation (the prod container refused), scoped name-compat, and the
self-expiring deny all behave. One bug found and fixed there: the proxy now unlinks a stale socket
before listening.

### Consequences / expectations

- This piece does **not** drop `privileged`/`pid: host`/`network: host` from the *forge* container
  (that is step 4). It removes the forge's *unrestricted* socket: the forge can no longer create
  arbitrary containers or touch ones it does not own.
- Unlike fwknop (where "helper down" degrades to "cannot gate"), the Docker proxy is a **hard
  dependency** — forge with no Docker does nothing useful. It must come up with the stack and be
  supervised; "proxy down" is a loud, fail-closed Doctor error, not silent degradation.
- Prerequisite ordering holds: the netns/kernel-module piece (3) and dropping `privileged` (4) still
  come after; this piece is what stops the forge from being able to re-grant itself root via Docker.

## Piece 3 — Kernel modules + network namespaces

### What runs where today (the starting point)

The fake-WiFi path runs host-root operations directly from inside the forge container (it works only
because the forge is `privileged` + `pid: host` + `network: host`):

- `hwsimWifi.js`: `modprobe mac80211_hwsim radios=N` / `rmmod mac80211_hwsim` (host kernel); `iw dev`
  (list the host's hwsim phys); `iw phy <phy> set netns <pid>` (move a radio into an instance's net
  namespace — needs the container's host PID, i.e. `pid: host`); `nsenter -t <pid> -n iw phy <phy>
  set netns 1` (release on stop); `ip link set wlan0_fake …`, `ip neigh flush/show`, `ping` (host
  net). The `runtime.exec(containerId, …)` calls in the same file act INSIDE the container (through
  the Docker proxy of piece 2) and are not host-root — only the `execFileAsync('iw'|'ip'|'nsenter'|
  'modprobe'|'rmmod'|'ping', …)` calls are.
- `virtWifi.js`: `insmod <virt_wifi.ko>` (host kernel).
- `hostSysctl.js`: writes the HOST's `/proc/sys` (via `/proc/1/root`) to put back kernel settings
  Android's init changed on boot.

### Target shape (same broker pattern as piece 1)

A **pure** half (`backend/src/lib/hwsimKernel.js`, new) with the no-I/O logic already in these files
— `parsePhyIfacePairs`, the module/param + `.ko`-path allowlist, the phy-name and pid validators —
shared by the forge (to pre-shape) and the helper (to re-validate). The helper gains a closed op
surface, each re-validating on its side; the forge modules become thin clients over
`forgeHelper.js`, keeping their function names so the call sites (`moduleRunner.js`,
`routes/instances.js` schedule*/release* hooks) barely change.

Helper ops and the key point — **the helper only ever touches the known fake-radio module and
hwsim phys, never real hardware**:
- `kmod-ensure { name }` / `kmod-reload { name }` — modprobe/rmmod, but only for an **allowlisted**
  module (`mac80211_hwsim` with its `radios=` param) and the one virt_wifi `.ko` at an allowlisted
  path. A name off the list is refused. This is "load the known modules", nothing else.
- `hwsim-list` — `iw dev`, parsed to phy/iface pairs.
- `hwsim-claim { phy, pid }` — `iw phy <phy> set netns <pid>`, after validating `<phy>` is a
  **mac80211_hwsim** phy (checked against the kernel, e.g. its `/sys/class/ieee80211/<phy>` driver)
  and `<pid>` is a live process. Moving a *fake* radio into some pid's netns is at worst a DoS
  (never a real NIC, never root), which bounds a compromised forge here.
- `hwsim-release { pid }` — nsenter into that pid's netns, move its hwsim phys back to netns 1.
- `host-sysctl-enforce` — run hostSysctl's read-current/put-back against the host `/proc/sys`
  directly (the helper IS on the host, so no `/proc/1/root` indirection), only for the fixed set of
  keys hostSysctl already owns.
- host-net glue (`ip link set wlan0_fake`, `ip neigh flush/show`, `ping <bridge-ip>`) — small
  helper ops, each over a validated interface name / container bridge IP.

Graceful degradation: helper down → fake WiFi cannot be set up; the forge logs it loudly and the
instance still boots (same spirit as piece 1), rather than crashing the start.

### Sub-steps (each shippable, forge keeps working) [DONE 2026-12-12]

1. **Module loading** (`kmod-ensure`/`kmod-reload`, allowlisted) — `virtWifi`'s insmod and hwsim's
   modprobe/rmmod. DONE.
2. **hwsim phy netns moves** (`hwsim-list`/`hwsim-claim`/`hwsim-release`) — the `pid: host`-dependent
   part; claim verifies the phy is a mac80211_hwsim radio (sysfs realpath) and the pid is live. DONE.
3. **host-net glue + host-sysctl** (`hwsim-reset-stale-iface`, `hwsim-neigh-probe`,
   `host-sysctl-enforce`) — the remaining `ip`/`ping`/`/proc/sys` operations. DONE.

The forge no longer runs modprobe/insmod/iw/nsenter/ip/ping or writes host `/proc/sys`; all of it is
behind the helper's allowlisted ops. Dropping `privileged` / `pid: host` / `network: host` is still
step 4.

**Known follow-up before step 4:** two `docker cp` calls in `hwsimWifi.integrate` (the HAL overlay)
still use the `docker` CLI, which talks to the raw socket, not the piece-2 proxy. Before step 4 they
must either point the CLI at the proxy (`DOCKER_HOST`) or move to dockerode `putArchive` (which
already honours `REDROID_FORGE_DOCKER_SOCK`). Not a kernel/netns operation, so out of piece 3's
scope, but it is a raw-socket use that step 4 removes.

## Piece 4 — Drop `privileged` / `pid: host` / `network: host` (the LAST step)

Only safe once every host-root operation has a home outside the forge AND pieces 2+3 are activated
and verified in prod. The live flip is therefore **blocked** on that. This section is the audit of
what the forge still does that needs each flag, done 2026-12-12.

### Audit — what still needs host privilege

Covered already (helper/proxy): fwknop/iptables-DOCKER-USER (piece 1), all Docker (piece 2, via the
proxy socket), modprobe/insmod/iw/nsenter/ip/ping + host `/proc/sys` (piece 3). Confirmed clean:
the forge does **not** write `/sys/fs/cgroup` (helper `apply-limits` covers it), and there are no
other `nsenter`/`setns` uses. (Update: the read-only `/sys/fs/cgroup` bind was later dropped from the
hardened posture too — the cgroup/proc reads moved to the helper's `instance-mem-stats` /
`instance-app-memory` / `video-session-scan` ops; the bind stays only in the privileged prod override.)

**Still host-dependent — must move before the flip:**
1. **`scrcpyLauncherTest.js` — iptables on the INPUT chain** (host-net + privileged). DONE
   2026-12-12: pure `launcherFirewall.js` + `helper/launcherFirewallHost.js` + ops
   `launcher-fw-open`/`close`/`sweep`; the forge delegates through a `fw` client. The helper pins the
   rule to its own configured launcher-test port (`REDROID_FORGE_HELPER_LAUNCHER_PORT`, default
   15599) and validates the source CIDRs, so a compromised forge cannot open an arbitrary INPUT port.
2. **`binder.js` — reads `/proc/1/root`** (needs `pid: host`). DONE 2026-12-12 (chosen: helper op).
   Only the LEGACY binder path used it (binderfs is bind-mounted and read locally). New
   `helper/binderHost.js` + op `binder-check-nodes { paths }` reports existence + world-access for
   `/dev/(binder|hwbinder|vndbinder)N` paths only. `binder.loadHostNodes()` caches a snapshot the
   sync slot logic reads (hostExistsSync/hostWorldAccessible); the create/recreate flows and Doctor
   await it (no-op on binderfs). The `/proc/1/root` reads are gone.
3. **The `docker` CLI** (`docker exec`/`docker cp` in androidExec, appEvents, androidRestartWatch,
   nvencService, cpuFix, venus3dService, hwsimWifi, virtWifi) still talks to the socket directly.
   → set `DOCKER_HOST=unix://<proxy socket>` **globally** in compose so every CLI call is policed by
   the proxy (not a per-call code change). DONE on dev 2026-12-12 and VERIFIED live: the exec hijack
   round-trips through the proxy's raw splice (helper logged `ALLOW POST /v1.54/containers/.../exec`
   + `/exec/.../start` as owned on an instance start). Still to do on prod + removing the raw
   `/var/run/docker.sock` mount from the BASE compose (that is the step-4 flip; a compose override
   cannot remove a base volume, so it is prod-gated).

**Piece 2 activation on dev [DONE 2026-12-12].** The dev forge points dockerode + the CLI at the
proxy (`REDROID_FORGE_DOCKER_SOCK` + `DOCKER_HOST`), owner id `dev`, and after migrating
prueba-webview and recreating its VA-API sidecar the proxy runs **label-only** (no name-compat) with
no prod exposure. Full instance lifecycle (create+label, start, sidecar ensure, exec, stop) verified
through the proxy. Two gaps found + fixed live: `GET /events` was missing from the allowlist, and an
op on a NON-EXISTENT container returned 403 (broke inspect-then-create); both fixed with tests.
4. **`network: host` → the forge's own networking.** With it, the forge listens on host
   `127.0.0.1:8099` and reaches instance ADB at `127.0.0.1:<adbPort>` (the published ports). Without
   it the forge is on a bridge and must (a) publish 8099 via `ports:` and (b) reach instances at
   their **bridge IP:5555** instead of host loopback.
   - **Code prep DONE 2026-12-12 (offline):** `backend/src/lib/adbTarget.js` is the single resolver
     for how the forge reaches an instance's ADB — `127.0.0.1:<adbPort>` by default, or
     `<bridge IP>:5555` when `REDROID_FORGE_ADB_VIA_BRIDGE=1`. Wired into the two forge→instance ADB
     chokepoints: `scrcpy/viewerSession.js` (the scrcpy video session) and `routes/viewer.js` (the
     live-preview capture hub; screenshotCapture/captureHub take the resolved host). Default off =
     today's behaviour exactly. So the switch is one env var, not a code change.
   - **No listen code change needed:** `httpListeners` already binds extra hosts via
     `REDROID_FORGE_BIND_HOST` (incl. `0.0.0.0`); the flip sets that + adds `ports:` in compose.
   - **Still flip-time (lockout-risk, prod-gated):** drop `network: host`, attach the forge to the
     instances' docker network so bridge IPs are reachable, set `REDROID_FORGE_ADB_VIA_BRIDGE=1` +
     `REDROID_FORGE_BIND_HOST=0.0.0.0` + publish 8099. Verify ADB/scrcpy/preview over bridge IPs.

### Order

1. Move scrcpyLauncherTest's iptables to the helper. 2. Resolve binder's `/proc/1/root` (bind-mount
or helper op). 3. Global `DOCKER_HOST` → proxy; drop the raw `/var/run/docker.sock` bind. 4. The
networking rework (publish 8099, switch ADB target to bridge IPs, forge joins the instance network).
5. Flip `privileged`/`pid: host`/`network: host` off in compose; Doctor confirms each capability is
gone. Each step keeps the forge working; the flip is last and live-gated on 2+3 being verified.

## Open questions

1. fwknopd config/keys location once the helper owns it — RESOLVED (piece 1): helper state dir.
2. Whether `fw-open-adb` should run the real SPA knock — RESOLVED (piece 1): keep as best-effort.
3. (Piece 2) Proxy as a **second** privileged component vs folding Docker into the helper —
   RESOLVED 2026-12-12 (signed off): second component, HTTP-shaped (helper/dockerProxy.js), hosted
   by the helper process (one thing to supervise, two sockets).
4. (Piece 2) self-update — RESOLVED 2026-12-12: brokered in the helper (option 1). The forge no
   longer starts a socket-mounting child; helper/selfUpdateHost.js re-derives the compose context
   from Docker, re-validates action/tag, and runs the unchanged selfUpdate.sh on the host process
   (which survives the forge being recreated). selfUpdate.js is now a thin client over the helper.
