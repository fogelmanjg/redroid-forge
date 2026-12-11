# Design — #70 Instances that are not `privileged`

> Status: **draft for review** (2026-12-09). Grounded in the dev experiment
> (`~/redroid-forge-exp-noprivileged`, container `redroid-exp-15`, Android 15, kernel 6.8).
> Nothing here is wired into the forge yet. Open decisions are marked **[DECISION]**.

## Goal

Run each Android instance without `HostConfig.Privileged: true`, so that a viewer/operator with
root inside an instance (e.g. via ADB) can no longer reach the host. The host stays untouched:
no writes to host sysctls, no access to other instances' data, no raw block/kernel access.

The validated full module combination (serial 15: gapps + hwenc + hwdec + arm-translation +
aurora + wifi-interno) must keep working.

## What the experiment proved

A15 boots unprivileged in ~15 s with real GPU (radeonsi renoir, GLES 3.2) and working network,
under this sandbox, with the host verifiably untouched:

- **Capabilities** (drop ALL, then add back two groups):
  - Docker's DEFAULT runtime set, the baseline Android's own init needs: `AUDIT_WRITE CHOWN
    DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_RAW SETFCAP SETGID SETPCAP SETUID
    SYS_CHROOT`. **Confirmed necessary (11/12/2026):** with these dropped, init's
    `StartPropertyService` `lchown` of `/dev/socket/property_service_for_system` fails `EPERM`
    (no `CAP_CHOWN`) and init `InitFatalReboot`s ~3 s in — the container exits before Android
    starts, with no graphics involved (the earlier "`IAllocator/default` not in the VINTF
    manifest" trail was a red herring: a healthy privileged instance logs it too and serves
    gralloc over HIDL `@2.0`). `SETGID`/`SETUID`/`FOWNER`/`MKNOD` are needed the same way.
  - The extras redroid/Android needs ON TOP of that baseline: `AUDIT_CONTROL BLOCK_SUSPEND
    DAC_READ_SEARCH IPC_LOCK NET_ADMIN SYSLOG SYS_ADMIN SYS_NICE SYS_PTRACE SYS_RESOURCE
    WAKE_ALARM`.
  - 25 in all. Still dropped (in neither group): `PERFMON SYS_MODULE SYS_RAWIO SYS_BOOT SYS_TIME
    SYS_PACCT MAC_ADMIN MAC_OVERRIDE BPF CHECKPOINT_RESTORE LINUX_IMMUTABLE SYS_TTY_CONFIG`.
- **seccomp** (`redroid-forge-instance.seccomp.json`, default ALLOW): ERRNO on the mount-handle /
  module / kexec / swap / perf_event_open family; `clone3` → ENOSYS; `unshare`/`clone` with
  `CLONE_NEWUSER` denied; `setns` only for `CLONE_NEWNS`; `bpf` cmds 9/17/28/33 denied
  (DETACH + tracing/link/iter); loop ioctls `LOOP_SET_STATUS/64`, `LOOP_CHANGE_FD`,
  `LOOP_SET_CAPACITY`, `LOOP_CTL_REMOVE` denied.
- **AppArmor** (`redroid-forge-instance.apparmor`): two profiles — `-setup` (permissive, for the
  start-up script, with `change_profile`) and `redroid-forge-instance` (strict, for Android).
  The strict one denies new/remount/umount of `/proc`, binds into or out of `/proc`+`/sys`,
  writes under `/sys` except the instance's own cgroup + bpffs, and the host-global filesystem
  types (sysfs/debugfs/tracefs/securityfs/efivarfs/pstore/binfmt_misc/fusectl/configfs).
- **Fake `/proc/sys` + `/proc` + `/sys/.../block` + `/sys/kernel/debug/dri`** laid down by the
  setup script before Android starts, so Android writes copies on tmpfs, never the host.
- **Devices**: `--cgroupns private`; device-cgroup rules `c 238:* rmw` (binder) and the loop
  rules (see §Loops); devices `/dev/loop-control`, `/dev/dri/renderD128`, `/dev/dma_heap/system`.
- **Boot args** must include `qemu=1 androidboot.hardware=redroid` (without them `ro.hardware`
  is `unknown` and the GPU composer falls back to framebuffer).

Verified closed from inside (root): host sysctl writes, re-mounting real `/proc/sys` over the
copies, re-binding `/proc/meminfo`, removing the device cgroup filter (`BPF_PROG_DETACH`),
replacing it (`BPF_F_REPLACE` rejected by the kernel), raising the instance's own cgroup limits
(see §Limits), cross-instance APEX injection via loop ioctls.

## Integration points in the current code

| Concern | Today | Change for #70 |
|---|---|---|
| Container create | `dockerRuntime.create()` sets `Privileged: true`, `Memory`/`CpusetCpus` on the scope, `RestartPolicy: unless-stopped` | New unprivileged create: `CapDrop:[ALL]` + `CapAdd:[…]`, `SecurityOpt:[seccomp=…, apparmor=redroid-forge-instance-setup]`, `Devices`+`DeviceCgroupRules`, `CgroupParent`, **no** `Privileged`, **no** `Memory`/`CpusetCpus` on the scope, `RestartPolicy: no`, entrypoint = busybox + `setup.sh`, boot args prepended with `qemu=1 androidboot.hardware=redroid` |
| Resource limits | `Memory`/`MemorySwap`/`CpusetCpus` on the container scope (`create()` / `updateResources()`) | On a per-instance **parent slice** above the cgroupns root (see §Limits) |
| Restart ownership | Docker `unless-stopped` + `androidRestartWatch` (Android-level) + `externalStartWatcher` | Docker `no`; the forge owns every (re)start through the **boot queue** (see §Boot queue); host-boot recovery becomes the forge's job |
| meminfo | `meminfoFix.installRcTrigger()` drops a `.rc` so Android's init binds `/proc/meminfo` | Strict profile denies that bind → move the bind into `setup.sh` (see §meminfo) |
| Modules | stages 3–6 of `moduleRunner.js` (unchanged) | unchanged; they run the same way |
| Profile/asset loading | — | setup.sh + the two profiles + the seccomp json are shipped assets, loaded on the host via the #71 helper (see §Profiles) |

## Shipped assets

Three files move from the experiment folder into the repo (and a copy into the host where the
forge runs):

- `backend/assets/instance-sandbox/setup.sh`
- `backend/assets/instance-sandbox/redroid-forge-instance.apparmor` (both profiles)
- `backend/assets/instance-sandbox/redroid-forge-instance.seccomp.json`

`setup.sh` is bind-mounted read-only into the container (`/.exp/setup.sh` → a stable path such as
`/.redroid-forge/setup.sh`), together with a static `busybox` (host `/usr/bin/busybox`, or one we
ship) at `/.redroid-forge/busybox`, which is the container entrypoint. The AppArmor profiles and
the seccomp json are host-side: the profiles must be loaded into the kernel (`apparmor_parser -r`)
and the seccomp json referenced by path in `SecurityOpt`.

## Boot queue

**Why.** Android's apexd grabs the first ~36 free host loop devices at boot (measured:
`apexd-bootstrap: Need to pre-allocate 36 loop devices for 33 APEX packages`, taken ~4 s after
`docker start`, when `getprop apexd.status` goes `activated`). Two instances whose exclusive
windows overlap would race for the same "first free" loops. The queue serializes **only that
window**, not the whole boot.

**Shape.** A single module-level promise chain (the same pattern as `hwsimWifi.js`'s
`hwsimClaimTail`), with a per-attempt timeout so one hung start cannot jam the host forever. One
"start token" at a time:

1. acquire the token;
2. compute the first-N-free loop minors (`losetup -f` + the count apexd needs) and **re-create**
   the container with device rules for exactly that range (cheap now — payloads are on a volume,
   not copied; see §Loops L2);
3. `runtime.start(containerId)`;
4. set the parent-slice limits (see §Limits) — the slice exists only after start;
5. wait until `apexd.status == activated` (or a timeout, ~30 s);
6. release the token.

After release, the next instance may start while this one keeps booting Android (the loops it
grabbed stay allocated for its whole lifetime). This queue is independent of, and composes with,
the hwsim claim queue (which already serializes wifi radio claims) — see
`project_redroid_orquestadores_multiples_conflicto`.

**Restart ownership.** With `RestartPolicy: no`, Docker no longer restarts instances on crash,
Docker restart, or host reboot. The forge must:

- route every start/restart (`routes/instances.js` start/restart/create, `androidRestartWatch`'s
  restart callback) through the queue;
- on forge start-up, reconcile: start the instances that should be running, through the queue
  (an ordered, serialized version of what the restart policy used to do on host boot).

`externalStartWatcher.js` stays useful (a `docker start` by hand is still "external"), but Docker's
own restart-policy starts disappear.

## Loops **[DECISION]**

The serious risk — cross-instance APEX injection — is **already closed** by the seccomp ioctl
denylist, regardless of what we do here. What is left is (a) reading other instances' loops (they
are public, identical APEX images — harmless) and (b) exhausting the host loop pool (a DoS between
instances).

The clean fix would be per-instance loop minors via Docker `DeviceCgroupRules` (`b 7:<n> rmw` for
exactly the range apexd will grab). **The obstacle:** `DeviceCgroupRules` is frozen at container
**create**, but the free-loop range is only known at **start**, and it changes over the instance's
life (stop today, others start, the first-free window moves). apexd always takes the first N free
globally, so a fixed per-instance range cannot match what apexd actually grabs unless we re-create
the container at every start — too expensive, because module injection (`docker cp` of gapps/arm,
hundreds of MB) happens at create.

**Chosen: L2 — per-start device rules via cheap recreate (user decision, 2026-12-09).**

The frozen-rules obstacle is removed by making container re-create cheap, so the forge can create
fresh `DeviceCgroupRules` for the exact first-N-free loop range at **each start**, inside the
boot-queue window:

1. **The big module payloads stop living in the container's writable layer.** Only two modules
   are large and go into the read-only image partitions under `/system`: **arm-translation**
   (~28 MB → `/system/{lib64,bin,etc}`) and **gapps** (~311 MB → `/system/product` and
   `/system/system_ext`; `/product` and `/system_ext` resolve into `/system`, so a single overlay
   on **`/system`** covers both). These stop being `docker cp`-ed into the disposable layer and
   instead live in a persistent **per-instance payload volume**, prepared once (or when modules
   change), not on every start. `backend/src/lib/payloadAssembly.js` assembles that payload by
   driving the two modules through their existing injectable `copy` seam (no module change, their
   sha256 verification still runs); unit-tested in `backend/test/payloadAssembly.test.js`.

   Everything else keeps `docker cp` and is simply re-run on each cheap recreate: the small
   `/vendor` injectors (codec2 HAL, redroid-gralloc-fix, the meminfo `.rc`) are a handful of files
   and some PATCH existing image files (read-modify-write, which the overlay model does not
   express), and aurora-store is a runtime `pm install` into `/data`. So the overlay is `/system`
   only; `/vendor` is not overlaid.
2. **`setup.sh` overlays the payload onto `/system`** before Android starts, under the permissive
   `-setup` profile (overlayfs is not in the denied fstypes; real root + `SYS_ADMIN` inside the
   container can do it). **Validated in the experiment (2026-12-09)** with the exact shape to use:
   the payload is a **read-only lower layer** (higher priority than the original), and there is a
   **writable upper layer** so boot-time writes to `/<part>` still work:
   `mount -t overlay -o lowerdir=<payload>/system:<orig-system>,upperdir=<rw>,workdir=<rw> …
   /system` (the original `/system` is bind-mounted aside first, since a dir cannot be its own
   lowerdir). **A read-only overlay (no upperdir) does NOT boot** — Android writes under `/system`
   early and zygote's socket never comes up; the upper is required. The merged `/system` is
   identical to what `docker cp` produced — and in fact the overlay *fixes* the 64-bit native
   bridge, which `docker cp` left as "libndk_translation.so not found" (a linker-placement issue).
   In the real forge the upper is a **per-instance volume** (persists across recreates and holds
   both the seeded payload and any boot writes); the experiment used a tmpfs upper with the
   payload as a separate read-only lower.
3. **Re-create is now cheap** (no multi-hundred-MB copy), so the boot-queue start step re-creates
   the container with device rules `b 7:<first> … b 7:<first+N-1>` for the loop minors apexd will
   actually grab, computed from `losetup -f` at that instant while the queue token is held.

This closes both residuals (pool exhaustion and reading other instances' loops), giving true
per-instance loop isolation. Cost: a module-injection rework (payload volume + overlay in
setup.sh) and recreate-on-every-start. *(L3, a kernel loop-device namespace, does not exist and is
not pursued.)*

**Overlay mechanism validated (2026-12-09):** `/system` overlaid with the arm-translation payload
boots A15 unprivileged in ~13–15 s on a clean `/data`, `system_server` stable, `abilist` gains
`arm64-v8a`, and the 64-bit native bridge loads (it did not with `docker cp`). Two lessons folded
into the shape above: the overlay must be **writable** (upper layer), and `/data` pollution from
earlier crash-looped experiments mimics an overlay failure — always test on a fresh `/data`.
Still owed through the forge: an actual ARM game drawing a frame unprivileged (serial-15 proved it
privileged), the 32-bit native bridge (needs the 32-bit `libndk` in `/system/lib`, not shipped in
the lib64-only payload — non-fatal today), and `/product`+`/system_ext` overlays for gapps.

## Limits (cgroup self-raise) **[DECISION mostly settled]**

Root inside an instance can raise its **own** `memory.max`/`pids.max` because `setup.sh` remounts
`/sys/fs/cgroup` rw (Android needs it for its apps) and the container sits at its cgroupns root.

**Fix (verified):** put the enforced ceiling on a **per-instance parent slice** above the
cgroupns root, which the instance cannot see or reach. Run with
`--cgroup-parent=redroid-forge-<id>.slice` and **do not** pass Docker `Memory`/`CpusetCpus` (those
would land on the scope, which the instance can raise). The forge sets `memory.max`,
`memory.swap.max`, `pids.max`, `cpu.max`/`cpuset.cpus` on that slice. Verified: the instance can
set its own scope to `max`, but the slice cap (min down the chain) holds and is invisible from
inside.

Timing: the slice is created by Docker/systemd at **start**, not create. The boot-queue step sets
the slice limits right after `runtime.start()`, before Android advances (step 3 above).
Alternative: pre-create the slice as a transient systemd unit with the limits already set, then
`--cgroup-parent` into it. **[DECISION]** post-start-set (simpler, verified) vs pre-create.

`updateResources()` (live cpuset/memory change, used e.g. for the cores UI) must target the slice
for unprivileged instances, not the scope.

## meminfo

The `/proc/meminfo` bind that `meminfoFix.js` has Android's init perform (via
`redroid-forge-meminfo.rc`) is denied by the strict profile (`deny mount -> /proc/**`). Move the
bind into `setup.sh` (it runs under the permissive `-setup` profile, before Android):

```sh
[ -f /vendor/.redroid-forge-meminfo ] && $X mount -o bind /vendor/.redroid-forge-meminfo /proc/meminfo
```

The forge keeps generating and refreshing the file and binds it onto
`/vendor/.redroid-forge-meminfo` at create (`meminfoFix.prepareBinds`, unchanged). Only the final
bind moves; the `.rc` install (`installRcTrigger`/`ensureRcTrigger`) is skipped for unprivileged
instances. Verified: `dumpsys meminfo` reports the capped Total RAM, and Android cannot re-bind
`/proc/meminfo` afterwards.

## Profiles / assets loading (via #71 helper)

Loading AppArmor profiles into the kernel is a root operation. Per #71 (the forge without
root-equivalent access), this goes through the small privileged helper, which validates the
request and loads only the forge's own profiles — the forge itself does not get blanket
`apparmor_parser`/root. The helper is responsible for:

- `apparmor_parser -r` of the two shipped profiles (idempotent, on forge start / deploy);
- making sure the seccomp json and `setup.sh`/`busybox` are present at their host paths.

Until #71's helper exists, a thin wrapper (the `sudo -n -u claude sudo -n` pattern) can load them,
but the design target is the helper.

## Doctor checks

- the two AppArmor profiles are loaded (`apparmor_status`/`aa-status`);
- the seccomp json + setup.sh + busybox assets are present;
- free host loop count is not dangerously low (ties into §Loops L1);
- (informational) which instances are unprivileged vs still privileged during rollout.

## Rollout **[DECIDED 2026-12-11]**

Two layers, one deferring to the other.

**Layer 1 — what sandbox an instance runs (a property of the instance).** A per-instance
**tri-state string**, `instance.unprivilegedMode`, deliberately not a boolean:

- `'privileged'` / `'unprivileged'` — **pin** the instance; immune to the global moving.
- `'default'` — **defer** to the forge-wide default, resolved *fresh on every (re)start* (never a
  value frozen at create).

The three literal words (not `on`/`off`/`true`/`false`) are a safety choice: `parseMode()` rejects a
bare boolean or any other value with a 400, so a typo or a stray boolean never silently resolves to
the less-isolated path. The forge-wide default is the env `REDROID_FORGE_DEFAULT_UNPRIVILEGED`
(off = privileged unless set), read fresh each call and set **independently in dev and prod**
(`docker-compose.override.yml` vs `docker-compose.yml`). It starts **off** so prod is byte-for-byte
unchanged; validate instance-by-instance with `unprivilegedMode: 'unprivileged'`, then flip the
global once (AMD + Intel + all modules) and every `'default'` instance migrates on its next boot.
Rollback is symmetric: drop the global and they retreat.

Because an instance's privileged-ness is baked into its container at create, a resolved-target
change must be applied by a **re-create**, in both directions, on the next (re)start:

- target `unprivileged` → `recreateUnprivilegedRuntime` (already re-creates every start; mints a
  `sandboxId` first if the instance never had one).
- target `privileged` while the live container is a sandbox → `recreatePrivilegedRuntime` (tears the
  sandbox down, builds a plain privileged container; `/data` untouched, the old slice goes unused).

`instance.unprivilegedActive` caches *what the live container actually is*, so the (re)start path
can tell a pending cross-over from a steady state. Legacy records (bare `unprivileged: true`) are
honoured as a pinned `'unprivileged'`. Every instance — privileged ones included — gets a stable
`sandboxId` at birth, so a `'default'` instance can cross into the sandbox later with no first-boot
special case. NVIDIA (venus3d/nvenc) stays privileged-only for now
**[DECISION — open question already flagged to the user]**.

**Layer 2 — who is warned (a property of the viewer's role).** The policy is a **soft** one: the
sandbox decision is role-agnostic (anyone who can create/start runs what the instance resolves to;
no hard gate, no 403). The only role-dependent behaviour is the **cartel**: an instance that is not
fully in the sandbox carries an admin-only `securityNotice` (`privilegedNoticeFor()` in the instance
serializer) saying it runs root-equivalent. Operator and viewer get **no** such signal — the soft
policy the user chose is that a non-admin handed a privileged instance can run it but is never
*alarmed* that it is privileged (no hint that they stand on the powerful path); only the admin, who
sees the whole picture, is warned, so even the admin does not spin one up casually.

SECURITY-MODEL.md (+ .es.md) gets a section describing the unprivileged model; the 1.2.0 host
sysctl guard becomes unnecessary for isolated instances and is noted as such.

## Open decisions

1. **Loops:** ~~L1 vs L2~~ → **L2 chosen** (2026-12-09): overlay-based module payloads + per-start
   device rules + recreate-on-start.
2. **Slice limits:** set post-start inside the boot queue (simpler, verified) vs pre-create a
   transient slice. *Default: post-start unless you prefer otherwise.*
3. **NVIDIA:** privileged-only for now? *(open question already flagged.)*
4. ~~**Rollout flag** name/default~~ → **DECIDED 2026-12-11** (see Rollout): tri-state
   `instance.unprivilegedMode` (`privileged`/`unprivileged`/`default`) + env
   `REDROID_FORGE_DEFAULT_UNPRIVILEGED` (ships **off**, dev != prod), re-resolved each (re)start with
   a cross-over re-create both ways; soft role policy with an admin-only privileged cartel.

## Validation still owed (through the forge, not by hand)

End-to-end boot of a module-laden instance unprivileged: gapps + arm-translation (real ARM game),
hwenc + hwdec (VA-API daemon socket + Codec2 HAL), wifi-interno (hwsim radios into the netns).
By-hand `docker cp` injection is not faithful (linker namespace), so this must run through the
forge's own injection path. Then Intel (n02) and, last, Android 11.
