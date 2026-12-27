<!--
  Adopted 2026-12-27. Basis: ~/modernizacion/auditoria-redroid-forge/VERSIONING-propuesta.md (QA-lane
  Claude, 26/12), refined by the personal Claude + the maintainer. This is the policy the CHANGELOG
  preamble now points to; it replaced the strict-SemVer block used from 1.0.0 to 1.6.26.
-->

# Versioning policy

> **Status: adopted 2026-12-27**, starting with `2.0.0-beta.1` (the first suffixed pre-release toward the
> 2.0.0 walled milestone; `1.6.26` was the last of the old bare-number line). The decisions that were
> open in the draft are resolved at the bottom of this file.

## Why this is not plain SemVer

redroid-forge is **deployed, not consumed as a library**: nobody pins `^1.0.0` against it through a
dependency resolver. The version number is read by **a human** deciding whether to upgrade a host. So we
version for **human legibility (by milestones)** over the machine contract of SemVer — while keeping the
one part of SemVer that still matters here: **tell the operator when an upgrade needs action.**

Keeping it implicit meant re-litigating "how big is this?" at every release. This makes it explicit.

## Maturity stages (what the big number says)

- **0.x** — starting out; nothing is a contract.
- **1.x** — "it works and we're finding the shape." A core path runs end to end (that was 1.0.0); the
  line matures features and explores **without breaking existing setups**.
- **2.x+** — "a product with a clear contract." Each major is a chapter, each channel is marked, each
  break is documented.

## What triggers each number

- **MAJOR (X.0.0) = a milestone**, i.e. a qualitative discontinuity — after it, the project is *another
  thing* or *much better*. Two flavours:
  - **Completeness:** "X now works end to end" (that was 1.0.0).
  - **Architecture / quality:** a structural change that fixes/optimizes many things at once, even with
    no new features.
  Majors are **reserved** — the number keeps meaning something (precedent: Total Commander bumped major
  only on architecture jumps, 32-bit, 64-bit).
- **MINOR (x.Y.0) = a compatible feature.** Partial progress toward the next milestone lives here.
- **PATCH (x.y.Z) = a compatible fix.** Bug fixes, no features, no breaks.

## Who owns the number: breaks vs milestones

- The **milestone drives the major**, not a break on its own.
- **Breaks are batched to the milestone:** held and released together at the next major, so an operator
  knows breaks only ever land **on a major** → predictable upgrades. Minors and patches never break.
- **"break = milestone" filter:** a break forces a major only when it is the visible tip of a deep jump
  (e.g. an architecture rewrite). An incidental break (renaming a variable) is not a milestone.
- **Emergency exit:** an unavoidable break that cannot wait for the milestone (e.g. a security fix that
  forces a config change) is a major on its own. Two flavours of major — "milestone, celebrate" and
  "forced break, act" — both legitimate discontinuities. The number says "something big happened"; the
  notes say which.

## Channels: stable vs pre-release

- **A bare number (`1.6.0`) is only for what is validated end to end.** A stable release is a promise you
  tested it and stand behind it.
- **Anything not yet validated ships as a pre-release with a version SUFFIX** (`2.0.0-rc.1`,
  `2.0.0-beta.1`). The suffix makes the *version string itself* sort below the final and warn the reader
  ("not signed off yet") — not just a flag on the hosting side. It also names what the pre-release is
  *for* (the milestone it leads to).
- **`latest` is the highest bare (non-pre-release) version.** With the rule above the pointer stays
  correct on its own, with no manual pin.

## Release notes

Anything that **requires operator action on upgrade** (install a new dependency, start a service, a
changed default, a different config format) goes in a fixed **"⚠️ Action required on upgrade"** section —
major or not. The number says "something big/discontinuous happened"; the notes say **what to do**.

## Applied to the current state (2026-12-27)

- **1.6.x** is exactly "1.x exploring": walled (unprivileged) mode works *in part*, not complete/stable
  across the fleet yet. v1.5.0 is the last bare/stable release; everything since is a pre-release, and
  `latest` already resolves to v1.5.0 **automatically** (every 1.6.x is marked pre-release — the two
  stragglers the QA draft flagged, v1.6.4/v1.6.5, are already fixed).
- **The walled stabilization is the next major, `2.0.0`** — a milestone on *both* axes: completeness
  (walled works end to end across the fleet) and architecture (privileged mode gone, the privileged
  helper model in). It is also where the batched breaks land: **default to unprivileged**, and **Node +
  the helper required on the host**. (This supersedes the earlier "promote to 1.7.0 Latest" wording in
  the changelog and notes.)

---

## Resolved decisions (2026-12-27)

1. **Adopt milestone versioning** and replace the strict-SemVer block at the top of `CHANGELOG.md` with a
   pointer to this doc. **→ Adopted.**
2. **Pre-release mechanism = version suffixes** (`2.0.0-beta.N` / `2.0.0-rc.N`), not bare numbers + the
   hosting pre-release flag. **→ Adopted.** The bare-number line was a smell — there were pre-releases
   numbered `1.6.4`–`1.6.26` but **no stable `1.6.0` ever existed**; under this policy they were pre-releases
   toward a milestone, not patches of a shipped 1.6 line.
3. **Walled stabilization target = `2.0.0`**, not 1.7.0. **→ Adopted.** privileged→walled+helper is the
   architecture discontinuity this policy calls a major, and the right place to batch the breaks.

**beta vs rc (clarified by the maintainer):** `-beta.N` while we are **not yet sure everything works**
(e.g. a path still failing, fleet validation incomplete); `-rc.N` once we think it is done and are only
doing final checks. We entered the 2.0.0 line at `-beta.1` for exactly this reason (NVIDIA Vulkan path
still broken; 46/48 not yet validated).

## Migration (done / in progress)

- ✅ Replaced the SemVer policy block at the top of `CHANGELOG.md` with a short pointer to this file.
- ✅ Stopped cutting bare `1.6.x` pre-releases. **`v1.6.26` is the last of the old numbering** (left as-is,
  a pre-release; nothing is renumbered retroactively).
- ⏳ Pre-releases toward the milestone are **`2.0.0-beta.1`, `-beta.2`, … then `2.0.0-rc.N`**; when the QA
  gate closes clean across the whole fleet (server01, n02, 46, 47, 48), cut the bare **`2.0.0`** → it
  becomes `latest` automatically.
- ⏳ The `2.0.0` notes will carry the **"⚠️ Action required on upgrade"** section for the batched breaks
  (default unprivileged; Node + helper required on the host).
