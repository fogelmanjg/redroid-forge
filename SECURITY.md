# Security policy

## What to know before installing

redroid-forge needs root-equivalent access to the host it runs on. Read
[docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) ([castellano](docs/SECURITY-MODEL.es.md)) first:
it lists every permission, what it changes on the host, what it downloads and how to remove it.

## Supported versions

Only the latest release gets security fixes.

## Dependencies

GitHub's Dependabot watches the npm dependencies (`backend/package-lock.json`): a new security
advisory for any of them raises an alert for the maintainer and, when a fixed version exists, a
pull request with the update. The other inputs of the image (the base image, FFmpeg,
`scrcpy-server`, redroid-hwenc) are pinned by digest, checksum or commit (see the security
model) and are reviewed by hand when they are updated.

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's private reporting
instead: on this repository, go to **Security → Report a vulnerability**.

Include what you found, how to reproduce it and which version you used. You will get an answer
within a week. This is a one-person project, so a fix may take longer, but you will be kept
informed and credited in the release notes if you want.

Things that are **by design** and documented in the security model (for example, that an admin of
redroid-forge or anyone with ADB access to an instance can become root on the host) are not
vulnerabilities by themselves. A way to get there *without* being admin or having been given ADB
access is.
