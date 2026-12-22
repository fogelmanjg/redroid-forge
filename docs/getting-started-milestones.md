# Getting started: milestones

**Languages:** English | [Español](getting-started-milestones.es.md)

redroid-forge stacks several independent layers: a booting Android instance, hardware
acceleration, scrcpy, remote access, OIDC login, and unprivileged (rootless) sandboxing. Getting
**one working instance** is quick — minutes. Bringing up **every** layer is a marathon, not a
sprint.

The failure mode for newcomers is to turn everything on at once — hardware *and* networking *and*
OIDC *and* scrcpy *and* unprivileged — hit a wall, and have no way to tell **which** layer is at
fault. This guide is the antidote.

> **The golden rule: add one layer at a time, verify it, then move on. Never stack two new layers
> in the same step.** When something breaks, you will know exactly which layer to blame, because
> everything below it already worked.

The milestones below go from the most forgiving setup to the strictest. Start permissive
(privileged, local, no auth) and tighten one axis per step. Each milestone assumes the previous
ones pass.

---

## Milestone 1 — A booting instance (the base)

**Goal:** create a single instance and watch Android reach the home screen in the live preview.

**Set up:** run the forge in the **easy / privileged mode** — the quick start that needs nothing on
the host but Docker (`docker compose -f docker-compose.yml -f docker-compose.prod-privileged.yml up
-d --build`; see [the README](../README.md#starting-the-app), [`REQUIREMENTS.md`](REQUIREMENTS.md)
and [`HOWTO.md`](HOWTO.md)). It is root-equivalent and insecure by design — fine for a local, trusted
machine while you learn; you harden it in Milestone 6. (The default compose alone is already the
hardened mode and needs a helper, so do not start there.) Then create **one** instance from a
validated image (see [`KNOWN-COMBINATIONS.md`](KNOWN-COMBINATIONS.md)), as a **privileged** instance
(the more forgiving mode; the privileged/unprivileged default lives in Settings — leave unprivileged
for Milestone 6). No modules, no GPU mode, no OIDC. Reach the UI over **localhost**.

**Verify:** the instance boots to the launcher in the live preview, and Doctor is green for the
basics.

**If it breaks here** it is the host/Docker/image baseline — not any layer below. Fix this before
adding anything.

---

## Milestone 2 — Hardware acceleration (GPU)

**Goal:** the instance renders on the host GPU, and (optionally) encodes/decodes video in hardware.

**Set up:** switch the instance to `gpuMode: host` (on NVIDIA this also needs the `venus3d` module
just to boot). Add `hwenc`/`hwdec` only if you want hardware video. Check what your GPU actually
supports in Doctor and [`KNOWN-COMBINATIONS.md`](KNOWN-COMBINATIONS.md).

**Verify:** a 3D app runs smoothly; Doctor shows the encode/decode your GPU offers.

**If it breaks here** — a black, frozen, or corrupt screen — it is the GPU/driver/mode layer, not
the base (which Milestone 1 proved). Note the AMD Polaris caveat: hwenc + hwdec at the same time is
known-unstable (see [`ROADMAP.md`](ROADMAP.md)); encode alone is fine.

---

## Milestone 3 — scrcpy / the expanded viewer

**Goal:** open an instance in scrcpy (or the in-browser expanded viewer).

**Set up:** use the launcher's **Test local scrcpy** first. If you reach the forge through anything
other than `localhost`, you also need `adbHost` set (see Milestone 4). Tips in
[`SCRCPY-TIPS.md`](SCRCPY-TIPS.md).

**Verify:** the test passes and scrcpy shows the live screen.

**If it breaks here** it is the scrcpy/adb path — ports, `adbHost` — **not** the display, which
Milestone 2 already proved by showing a picture in the live preview.

---

## Milestone 4 — Remote access / networking

**Goal:** reach the forge (and scrcpy) from another machine.

**Set up:** set the instance `bindHosts`, and expose the forge over Tailscale and/or a reverse
proxy (Caddy) with a domain. **Key gotcha:** a reverse proxy usually forwards only HTTP — it does
**not** carry the raw-TCP adb/scrcpy port. So behind a proxy, set `adbHost` to an address clients
can reach directly over TCP (e.g. the host's Tailscale IP), not the proxied domain.

**On a bridge/hardened forge (Milestone 6)**, the app's own bind hosts do **not** take effect on
save — apply them with the **"Apply & restart the forge"** button (a republish that recreates the
container with the new published ports). In host-net mode they apply on save instead.

**Verify:** open the UI, and then scrcpy, from a second machine.

**If it breaks here** it is networking/exposure (bind hosts, proxy, `adbHost`), not the app — which
Milestones 1–3 already proved locally.

---

## Milestone 5 — OIDC / authentication

**Goal:** log in with your identity provider (Keycloak, etc.) instead of local/none-mode access.

**Set up:** configure OIDC per [`SECURITY-MODEL.md`](SECURITY-MODEL.md). The **redirect base must
match the origin users arrive from** — the login page will not offer OIDC from an origin that is not
the configured redirect base.

**Verify:** log in end to end from the exact origin (domain/IP) your users will use.

**If it breaks here** it is auth / redirect-origin, not access — which Milestone 4 already proved.

---

## Milestone 6 — Hardening: unprivileged instances and an unprivileged forge (last, on purpose)

**Goal:** run instances in the hardened, rootless sandbox, and drop the forge's own root-equivalence
— the opposite of the easy mode you started in.

**Set up:** only once everything above works privileged. Two linked changes, both backed by the same
small privileged helper:
- **Harden the forge:** stop layering `docker-compose.prod-privileged.yml` and run the default
  compose alone (`docker compose up -d`). The forge is now unprivileged and reaches Docker through a
  filtering proxy — so install the helper first ([`helper/README.md`](../helper/README.md)); until it
  runs, Doctor's "Docker access" check fails.
- **Unprivileged instances:** flip the privileged/unprivileged default in Settings. The same helper
  applies their cgroup limits and loads their AppArmor profiles.

Background in [`design/70-unprivileged-instances.md`](design/70-unprivileged-instances.md) and
[`design/71-forge-without-root.md`](design/71-forge-without-root.md).

**Why last:** privileged mode grants the container "trust everything". That blanket silently
satisfies dozens of implicit contracts between Android, the host kernel, cgroups and the GPU.
Unprivileged removes the blanket, so each of those contracts now has to be met for real. That is a
feature — the sandbox audits your setup for you — but it means a problem can surface here that was
hidden before. Because you proved every layer below while privileged, if something breaks when you
flip to unprivileged you know it is **this** step, not one of the five under it.

**If it breaks here** it is the sandbox / host-kernel / cgroup interaction. Host environment
matters at this layer (kernel version, how cgroup v2 is mounted). See
[`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) and the design docs above.

---

Lost? Work **downward**: the lowest milestone that fails is where the problem is. Everything above
it is irrelevant until that one is green. More help in [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md).
