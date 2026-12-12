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

## Open questions

1. fwknopd config/keys location once the helper owns it — under `/run/redroid-forge` vs a persistent
   helper state dir (keys must persist across helper restarts; see fwknop.js getOrGenerateKeys).
2. Whether `fw-open-adb` should run the real SPA knock at all once the client is local to the helper,
   or keep it purely as the defense-in-depth it is today (the temporary ACCEPT rule is the part that
   actually gates). Lean: keep it, same reasoning as today's header comment.
