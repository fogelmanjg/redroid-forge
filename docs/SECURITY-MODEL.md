# Security model: what redroid-forge can do on your host

*[Leer en castellano](SECURITY-MODEL.es.md)*

This page is written for someone who does not know the author and wants to decide, before
installing, whether to trust this software on their machine. It answers the questions a careful
person would ask, including the uncomfortable ones. Nothing here is hidden elsewhere in the code.

## The short answer

> **What changed (#71, 2026-12).** Everything below that is ~~struck through~~ was the model up to
> and including 1.2.0, and is still what you get if you run plain `redroid` by hand, or run
> redroid-forge in its legacy mode (the `docker-compose.prod-privileged.yml` override, for a host
> whose hardening pieces are not installed yet). The **un-struck** text next to it is the hardened
> model redroid-forge moves to in 1.3.0. We leave the old wording visible on purpose, so you can see
> exactly what improved.

~~**redroid-forge needs root-equivalent access to the host.** Treat it like any other tool that
manages Docker for you (Portainer, Coolify, CasaOS…): whoever is an *admin* in redroid-forge, or can
reach an instance's ADB port, can effectively become root on the machine. That is not a bug that
will be fixed later; it is what running Android in containers with GPU access, binder and firewall
rules requires.~~

**redroid-forge no longer needs root-equivalent access to run.** The operations that genuinely need
root — driving Docker, iptables, kernel modules, network namespaces, host `sysctl` — were moved out
of the forge into a small, separate **privileged helper** that accepts only a *closed list* of
operations and **re-validates every one on its own side**. The forge talks to Docker through a
**filtering proxy** that lets it touch only the containers it created and checks every create
request against an **allowlist**: it accepts only the narrow set of fields a sandboxed Android
instance actually needs and refuses anything else — a privileged container, a shared host namespace,
a capability outside the sandbox set, a mounted Docker socket or host path, an unexpected device, a
volume it did not create, or a privileged `exec` into a running one. Unknown fields are refused, not
forwarded, so the check fails *closed*. So a bug in the forge, or a hostile *admin* in the web UI,
**can no longer trivially become root on the machine**.

Two honest caveats remain, and we would rather you know them:

- **Plain `redroid` upstream has none of this.** The redroid project's own instructions run each
  Android container with `docker run --privileged` — i.e. full host access per container, with no
  layer validating anything. redroid-forge is the layer that lets those same instances run
  **unprivileged** (a locked-down sandbox: dropped capabilities, seccomp, read-only cgroup, no raw
  host devices) and that does not itself hold root over your host. If you are comparing against
  "just run redroid in Docker", this is strictly more contained, not less.
- **A *privileged* forge is still powerful.** You can still choose to run the forge in its privileged
  deployment (some GPUs/images need it — see "What each Android instance gets" below), and ADB to a
  privileged instance is still effectively root on that container. The difference is that this is now
  a deliberate, whole-forge deployment choice made on the host, not something a bug or a web-UI admin
  can turn on — and the default deployment is the sandbox.

What keeps that safe is that, **by default, nothing is reachable from outside the host itself**:

- the web UI listens on `127.0.0.1` only;
- every instance's ADB port listens on `127.0.0.1` only;
- exposing either one to a LAN, a VPN or the Internet is always an explicit choice you make, per
  interface;
- in the hardened deployment the instances are also fenced off **from each other**: the forge and
  its instances share a dedicated bridge with inter-container traffic turned off, so one instance
  cannot reach another's ADB (or the forge's own API) across the Docker network — only the forge's
  management path to each instance is opened, by the privileged helper.

If you only ever open it on the host itself (or through your own reverse proxy with login in
front), the extra risk is small. If you expose it, turn on login first (see below).

## What the app container gets, and why

From [`docker-compose.yml`](../docker-compose.yml). The ~~struck~~ rows are what the container got up
to 1.2.0 (and still gets in legacy mode / with the `prod-privileged` override); the row next to each
is the hardened 1.3.0 default.

| Permission | What it is used for | What it means |
|---|---|---|
| ~~`/var/run/docker.sock`~~ → **`/run/redroid-forge/docker-proxy.sock`** | Creating/starting/stopping/deleting the Android instances | ~~**Root-equivalent by itself**: anything that can talk to the Docker socket can mount `/` of the host into a container~~ → **Not the raw socket.** A filtering proxy (in the privileged helper) that only lets the forge act on containers it owns and checks every create/exec/volume request against an allowlist — accepting only the fields a sandboxed instance needs and refusing privileged, host namespaces, extra capabilities, host devices, a mounted Docker socket or host path, and anything else (unknown fields fail closed) |
| ~~`privileged: true`~~ → **(dropped)** | ~~Binder, kernel modules, iptables, GPU devices~~ → those jobs are now brokered by the helper or done through explicit, narrow mounts | ~~Every device and every capability of the host~~ → **default container capabilities only** |
| ~~`pid: host`~~ → **(dropped)** | ~~Seeing/managing host processes~~ → the VA-API daemon and scrcpy are managed through Docker; `fwknopd`/netns moves live in the helper | ~~Can see and signal any process on the host~~ → **its own PID namespace only** |
| ~~`network_mode: host`~~ → **`bridge`** | ~~Listening on real interfaces, iptables, port knocking~~ → iptables/port-knocking are in the helper; the forge reaches instance ADB over the container network | ~~Shares the host's network stack~~ → **its own network namespace;** its port is published to host loopback only |
| `/run/redroid-forge` | Reaching the privileged helper (the broker for every root operation above) | A unix socket; the helper re-validates every request and owns the only root access |
| `/lib/modules` (read-only) | So the helper can match modules to the running kernel | — |
| ~~`/sys/fs/cgroup` (read-only)~~ → **(dropped)** | ~~Reading each instance's real memory use~~ → read host-side by the helper (`instance-mem-stats` / `instance-app-memory` / `video-session-scan`) | ~~Read access to the host's cgroup tree~~ → **no host cgroup access;** it asks the helper, which owns it |
| `/dev/binderfs` | Binder devices for Android | — |
| `./backend/data` | All of redroid-forge's own state | See "Where it keeps secrets" |

The app container itself runs as **root** inside the container (no `USER` in the Dockerfile) — but
~~given the Docker socket, running it as another user would not change the outcome~~ **that root is
now confined to the container: with no privileged flag, no host PID/network namespace and only the
proxy socket, container-root is no longer host-root.**

> **Legacy / not-yet-migrated hosts.** A host whose privileged helper is not installed and verified
> yet runs with `docker-compose.prod-privileged.yml`, which puts the four ~~struck~~ permissions
> back exactly as they were. That mode is byte-for-byte the old model; everything struck above
> applies to it. The goal is to retire it per host as each one is migrated.

## What each Android instance gets

~~Every instance is a `redroid` container started with **`Privileged: true`** (that is how redroid
reaches `/dev/dri` and binder; the alternative, listing devices by hand, breaks on many GPUs).~~

**A forge runs in one of two modes, and all of its instances share it** (#70, #116). The mode is a
property of the *deployment*, not a per-instance toggle, and the two do not mix on one forge:

- **Walled / unprivileged (the default deployment):** the forge runs behind the filtering proxy, and
  every instance is `Privileged: false`, with all Linux capabilities dropped and only the few Android
  needs added back, a seccomp profile, a private cgroup namespace with its real memory/CPU ceiling
  written *above* it (so Android cannot raise its own limit), and only the specific devices it needs
  — not "every device on the host". A walled forge **cannot** create a privileged instance even if
  asked: the forge rejects the request, and the proxy would refuse the spec anyway (the allowlist
  above). This is exactly what plain `redroid` upstream does **not** give you: its documented setup
  is `--privileged`.
- **Privileged (opt-in, and what upstream redroid always is):** the whole forge runs on the no-proxy
  deployment (`docker-compose.prod-privileged.yml`), and its instances are privileged — still
  available for GPUs/images that need it. ADB to one is effectively host root.

The forge **derives** which mode it is in (it probes whether it is behind the proxy), so it cannot
be tricked into believing it is sandboxed when it is not. Switching an existing forge between the
two recreates all of its instances in the new mode. Because the proxy is a hard wall, moving a
walled forge to the privileged deployment is a deliberate action taken on the host (redeploying
without the proxy) — never something the web UI can do to itself; the UI shows the operator the
exact command instead. **If you need both postures on one machine, run two forges — one walled, one
privileged.**

Consequences you should know about:

- **ADB in redroid has no authentication.** Whoever can connect to an instance's ADB port gets a
  shell, and `adb root` works. On a **privileged** forge, **ADB access should be considered root
  access to the host**; on a **walled** forge the blast radius is the sandbox, not the host (and
  instances cannot even reach each other's ADB — see the isolation note above). Either way the port
  is gated (see below).
- That is why ADB ports bind to `127.0.0.1` by default, and why the per-instance network panel lets
  you put them behind **port knocking** (fwknop) when you do expose them: the port stays closed
  until an authenticated user of the web UI opens it for a limited time.
- Apps *inside* Android are sandboxed by Android as usual. A malicious app is not, by itself, a way
  out to the host; an attacker with ADB is.
- **Android writes some of the host's kernel settings when an instance boots.** Its init scripts
  write `/proc/sys`, and in a privileged container that is the host's own (everything outside
  `net.*` is global). Without a guard, starting an instance turns unprivileged eBPF back on
  (`kernel.unprivileged_bpf_disabled`), lets any user profile the kernel
  (`kernel.perf_event_paranoid`), empties `kernel.modprobe`, makes any kernel oops take the whole
  host down (`kernel.panic_on_oops`), and changes `vm.overcommit_memory`, `kernel.pid_max` and
  others. Since 1.2.0, redroid-forge puts them back every minute: for every key Android is known to
  write, the value from the host's own sysctl configuration (`/etc/sysctl.d`, `/usr/lib/sysctl.d`...,
  in systemd's order), or else the kernel's or the distribution's default; keys with neither are left
  alone. Doctor ("Host kernel settings that Android overwrites") lists what was put back.
  `REDROID_FORGE_HOST_SYSCTL_GUARD=0` turns it off; then Doctor shows the differences, and
  `sysctl --system` on the host after instances start puts back what your configuration sets. This is
  a mitigation: for up to a minute after a boot the host runs with Android's values. ~~Instances that
  are not privileged, which removes the cause, are planned for 1.3.0~~ **Delivered in 1.3.0: an
  unprivileged instance cannot write the host's `/proc/sys` at all, which removes the cause outright
  (the guard above stays as defense-in-depth for any instance still run privileged)**
  ([GHSA-wg4h-ph4v-g63v](https://github.com/fogelmanjg/redroid-forge/security/advisories/GHSA-wg4h-ph4v-g63v)).
  Since 1.3.0 the guard itself runs in the privileged helper, not in the forge — the forge no longer
  writes `/proc/sys` directly.

## What it changes on the host

While running, redroid-forge may — ~~directly, from the privileged app container~~ **in 1.3.0,
only through the privileged helper, which re-validates each request and touches only its own
chains/modules** —:

- **load kernel modules:** `binder_linux` (needed), `mac80211_hwsim` (only for images with fake
  WiFi), `virt_wifi` (only if you build and enable that experimental module) — the helper loads only
  these, from an allowlist, never an arbitrary module a caller names;
- **add iptables rules:** in the `DOCKER-USER` chain (to gate ADB ports per interface) and in its
  own chain `REDROID_FORGE_FWKNOP_INPUT` (port knocking). It never flushes chains it did not
  create; a host that already runs its own `fwknopd` (for SSH, for example) is detected and left
  alone;
- **create Docker containers, images and volumes** for the instances, named after them;
- **create one more container, `redroid-forge-vaapi`**, from its own image: it runs only the
  shared hardware video daemon, with access to the GPU render nodes only (not privileged) and no
  network. It is separate so that open video sessions survive updates of the app, which is also
  why it keeps running after `docker compose down` (see "Removing it completely");
- **write host kernel settings in `/proc/sys`**, only to put back the host's own values where Android
  changed them (see above); never to values of its own choosing;
- **change permissions** (`chmod`) of the files it generates for instances (meminfo, CPU info,
  sockets of its own video daemons).

**Honest trade-off of the hardening (#71):** moving root out of the forge means that root now lives
in a **privileged helper that you install on the host** (`helper/redroid-forge-helper.service`, a
systemd unit running as root, owning the Docker-filtering proxy + the iptables/kernel/netns/sysctl
brokers). We are not hiding root; we are **relocating it from the big, network-facing web app into a
small process with no network listener and a closed, re-validating op surface** — far less attack
surface than "the whole forge is root". The forge keeps working (degraded) if the helper is absent,
and on a host where you have not installed it, you run the legacy privileged mode instead (the
`prod-privileged` override). Plain `redroid` has no such broker at all.

**What the helper leaves on the host** (so nothing here is a surprise): the systemd unit in
`/etc/systemd/system` (one per forge); its installed code in `/opt/redroid-forge-helper` (root-owned,
outside the forge checkout — `helper/install-helper.sh` puts it there so a compromised forge cannot
rewrite the code root runs, GHSA-7g32 A-03); the runtime socket dir `/run/redroid-forge`; the helper's
own writable state dir (the forge-republish ports override, fwknop keys/config); the **iptables**
chains it installs (the per-forge instance-isolation chain, the fwknop ADB chain, the launcher chain);
any **kernel modules** it `modprobe`s (e.g. `mac80211_hwsim`); and the self-update log under the
forge's data dir. The installer writes the unit into `/etc/systemd/system` and runs `systemctl`, and
the forge's self-update re-runs the installer to refresh that code — those are the host changes the
hardened model makes. Beyond this, redroid-forge does **not** install packages, create users or touch
sudoers; the Doctor page prints the exact command when something on the host is missing and never runs
`apt` for you. (Two optional, NVIDIA-only or experimental modules, `nvenc` and `venus3d`, need a helper
daemon on the host: the Doctor shows the systemd unit and commands, and you install them yourself, or not.)

## What it downloads, and from where

At **build time** (`docker compose up --build`), from the [`Dockerfile`](../Dockerfile):

| What | From | Verified |
|---|---|---|
| Base image `node:22-alpine` | Docker Hub | **Pinned by digest** |
| Alpine packages | Alpine mirrors | Alpine release fixed by the base image; package versions not pinned (Alpine drops old ones) |
| FFmpeg 8.0.1 source (built LGPL-only) | `ffmpeg.org` over HTTPS | **SHA-256 pinned** (taken from a GPG-verified release) |
| VA-API encoder daemon | `github.com/fogelmanjg/redroid-hwenc`, at a fixed tag | **Commit checked** (the build fails if the tag moved) |
| `scrcpy-server` 5.0.1 | Genymobile's GitHub releases | **SHA-256 pinned** |
| npm dependencies (`express`, `dockerode`, `openid-client`, `sharp`, `opusscript`) | npm registry | `package-lock.json`, installed with `npm ci` |

At **run time**, only these, and only when the feature is used:

| What | When | Verified |
|---|---|---|
| redroid images (`redroid/redroid:*`) | When you create an instance with an image you do not have | Docker Hub |
| Aurora Store APK | Only if you enable the `aurora-store` module on an instance | Fixed version, **SHA-256 pinned**, from F-Droid |
| Known-combinations database | Once a day by default (disable with `REDROID_FORGE_DB_CHECK=0`), from `fogelmanjg/redroid-forge-db` releases | **Signature verified** before parsing; applying it is always a manual action |
| Latest-release check | Only when you press the button; never automatic | Read-only call to the GitHub API |

Modules that need third-party, non-free files (Google Apps, ARM translation) **never download
them**: you provide the files, they are checked against a SHA-256 list, and the module only runs
after you accept a contract that says exactly what it does.

## Does it phone home?

No telemetry, no analytics, no accounts on a server of the author. The only outgoing requests are
the ones in the table above. The two GitHub ones are plain anonymous downloads with default HTTP
headers (the release check adds `User-Agent: redroid-forge`, which the GitHub API requires); there
is no identifier of your installation in them. GitHub sees your IP address, as with any download.

## Logging in and who can do what

- **`REDROID_FORGE_AUTH=none` is the default.** With no login, whoever reaches the web UI can do
  everything, including deleting instances. That is acceptable only while it listens on
  `127.0.0.1`. Running with no login is meant only as a first-boot setup state, and the forge now
  makes it impossible to miss: it logs a loud startup banner and Doctor's "Authentication" check
  flags it, with a link to the setup wizard. Choose a real mode before you expose the UI.
- Before exposing the UI, switch to **`local`** (built-in accounts, scrypt-hashed passwords) or
  **`oidc`** (Keycloak, Google, any OIDC provider), or both.
- Three roles: **viewer** (sees and uses the instances it is given), **operator** (creates and
  manages its own instances, within a CPU/RAM quota) and **admin**. Only admins change settings,
  modules and network exposure. Because of everything above, **give admin only to people you
  would give root on that machine.**
- New OIDC identities start with **no role** until an admin grants one.

### API tokens for scripts and tools

Scripts and tools use **API tokens** (Identities → API tokens), sent as
`Authorization: Bearer <token>`:

- a token **acts as the account that created it**, with that account's *current* role: lowering
  the account's role or deleting it takes effect on its tokens at once;
- tokens are **read-only by default** (only reading requests, and no live viewer, which can send
  input); read-write is an explicit choice;
- a token is shown **once**, when it is created; only a hash of it is stored;
- tokens can have an expiry, show when they were last used, and are revoked with one click;
- tokens cannot manage tokens: creating, listing and revoking them needs a real login, so a leaked
  token cannot mint more or hide itself.

Keep a token in a file only its user can read (`chmod 600`), never inside the script itself.

### Legacy: requests from the host itself without login

Before 1.1.0, any request **from `127.0.0.1` (or `::1`) without an `X-Forwarded-For` header** was an
admin with no login, so that local tools could use the API without credentials. API tokens replace
that, and it is now a setting on its way out (removed in 2.0.0):

- **new installs start with it off;**
- **installs that existed before 1.1.0 keep it on**, so that their local tools keep working, and the
  Doctor shows a warning until it is turned off (Identities → API tokens, or
  `REDROID_FORGE_TRUST_LOOPBACK=0` in `.env`, which always wins over the setting).

While it is on:

- **every user and process on the host is an admin of redroid-forge** (and so, through the Docker
  socket, root);
- **a reverse proxy on the same host must send `X-Forwarded-For`.** Caddy and Traefik add it on
  their own; **nginx does not** with a bare `proxy_pass`: add
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, or every visitor coming through
  nginx is an admin without logging in.

To check your setup, open the UI through your proxy in a private window: with login on, you must get
the login screen.

### Embedding the UI in another site

Only the app itself may show the UI inside a frame, so another website cannot hide it in an
invisible frame and trick a logged-in user into clicking its buttons (clickjacking). To embed it in
your own dashboard, list that dashboard's origin in `.env`:

```
REDROID_FORGE_FRAME_ANCESTORS=https://dashboard.example.org
```

Several origins go separated by commas or spaces, `https://*.example.org` covers subdomains, `self`
allows only the app itself, and `*` allows any site. Installs that existed before 1.1.0 keep
allowing any site until this is set, so that an existing embed does not break; the Doctor warns
meanwhile.

## Where it keeps secrets

Everything is under `backend/data/` in your checkout:

- `session-secret.json`: the key that signs login cookies;
- `users.json`: local accounts (scrypt hashes, never plain passwords);
- `settings.json`: settings, including OIDC client secrets if you configure them;
- `api-tokens.json`: API tokens (only their SHA-256, never the tokens themselves);
- `fwknop/`: port-knocking keys (written with `0600` permissions).

Since 1.0.1 the `backend/data/` directory is owner-only (`0700`) and every JSON file in it
`0600`, so other local users of the host cannot read them. Installs from before 1.0.1 are
tightened automatically at the next start. One side effect: the files belong to `root` (the
container's user), so to look at them from the host you need `sudo`.

## Removing it completely

1. Delete the instances from the UI: that removes each container and its Android data volume. (If
   you remove the `redroid-*` containers by hand instead, also `docker volume rm` their volumes.)
2. `docker compose down` in the checkout, then delete the checkout (that removes `backend/data`,
   backups included: copy them first if you want them).
3. `docker rm -f redroid-forge-vaapi` (the video daemon's container, which outlives the app on
   purpose).
4. Optionally `docker image rm` the redroid images and the `redroid-forge` image.
5. iptables rules it added go away with a reboot (they are not persisted); kernel modules it
   loaded are unloaded at reboot too.

Nothing else stays on the host.

## Reporting a security problem

See [`SECURITY.md`](../SECURITY.md).
