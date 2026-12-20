'use strict';

// "Declare, don't discover" (prod->unprivileged, #71). The DECLARED host network interfaces a forge
// may expose its own UI on and bind instance ADB ports to. Under `network_mode: host` the forge can
// DISCOVER them with os.networkInterfaces() (routes/network.js); under a bridge network it sees only
// the container's own interfaces, so discovery is useless and the admin must DECLARE the host's IPs
// instead. When a declared list is set it is authoritative; a host-net forge may still offer
// discovery on top as a convenience (routes/network.js decides, piece 2).
//
// Precedence -- same null-means-"never touched through the UI" rule as authMode/encodeBackend in
// settings.js:
//   1. settings.declaredInterfaces          -- non-null wins, even [] ("I declared an empty menu")
//   2. env REDROID_FORGE_DECLARED_INTERFACES -- baseline so a standalone forge works headless
//   3. null                                  -- nothing declared; network.js falls back to discovery
// Plenum is a FUTURE seam (it would seed the env/setting out-of-band); the forge only ever consumes
// a resolved list here and never depends on Plenum being present. See
// project_redroid_forge_prod_unprivileged_migracion (memory) for the design.

const { IP_SHAPE_RE } = require('./instanceParams');

const MAX_LABEL = 40;

// A single entry -> { address, label } or null if it is not a usable IP. `label` is cosmetic (the
// human name shown in the UI menu, e.g. "LAN"/"Tailscale"): trimmed, control chars removed, capped,
// '' when absent. Accepts either a bare IP string or an { address, label } object.
function normalizeEntry(raw) {
  let address;
  let label = '';
  if (typeof raw === 'string') {
    address = raw;
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    address = raw.address;
    label = raw.label;
  } else {
    return null;
  }
  if (typeof address !== 'string') return null;
  address = address.trim();
  if (!IP_SHAPE_RE.test(address)) return null;
  if (typeof label !== 'string') label = '';
  label = label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_LABEL);
  return { address, label };
}

// Dedupe by address, keeping the FIRST occurrence's label (so an earlier, intentional labelled
// entry wins over a later bare duplicate).
function dedupe(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (seen.has(e.address)) continue;
    seen.add(e.address);
    out.push(e);
  }
  return out;
}

// Parse the env form: comma-separated entries, each `address` or `label=address`. Only the FIRST
// `=` splits label from address, so an IPv6 address (which contains ':') survives a label prefix.
// Lenient: an entry that does not parse to a valid IP is dropped (env is startup config, with
// nowhere to report a per-entry error). Returns a normalized array, or null if nothing valid.
function parseEnv(str) {
  if (typeof str !== 'string' || !str.trim()) return null;
  const entries = str.split(',').map((s) => s.trim()).filter(Boolean).map((tok) => {
    const eq = tok.indexOf('=');
    if (eq > 0) return { label: tok.slice(0, eq), address: tok.slice(eq + 1) };
    return { address: tok };
  });
  const normed = dedupe(entries.map(normalizeEntry).filter(Boolean));
  return normed.length ? normed : null;
}

// Strict validation for a value arriving from the UI (routes/settings.js). null is allowed (clears
// the override back to env/discovery). Otherwise it must be an array of bare IP strings or
// { address, label } objects with a valid address. Returns { ok:true, value } (the normalized,
// deduped array or null) or { ok:false, error } with a message for the 400.
function validate(value) {
  if (value === null) return { ok: true, value: null };
  if (!Array.isArray(value)) {
    return { ok: false, error: 'declaredInterfaces must be an array of IP addresses (or {address,label} objects), or null to clear' };
  }
  const out = [];
  for (const raw of value) {
    const entry = normalizeEntry(raw);
    if (!entry) {
      return { ok: false, error: `declaredInterfaces contains an invalid entry: ${JSON.stringify(raw)}` };
    }
    out.push(entry);
  }
  return { ok: true, value: dedupe(out) };
}

// The effective declared list, or null when nothing is declared (precedence above). `s` is a
// settings object (settings.get()), `env` is process.env. Normalizes defensively even though the
// setting was validated on write.
function resolve(s = {}, env = process.env) {
  const fromSetting = s.declaredInterfaces;
  if (fromSetting !== null && fromSetting !== undefined) {
    if (!Array.isArray(fromSetting)) return null; // corrupt on disk -> treat as "not declared"
    return dedupe(fromSetting.map(normalizeEntry).filter(Boolean)); // may be [] (empty menu)
  }
  return parseEnv(env.REDROID_FORGE_DECLARED_INTERFACES);
}

// Just the addresses of the resolved list (or null) -- what appBindHosts (exposed) entries must be
// a subset of, and what the ADB bindHosts picker offers. Convenience for piece 2.
function resolveAddresses(s, env) {
  const list = resolve(s, env);
  return list ? list.map((e) => e.address) : null;
}

module.exports = { normalizeEntry, parseEnv, validate, resolve, resolveAddresses, MAX_LABEL };
