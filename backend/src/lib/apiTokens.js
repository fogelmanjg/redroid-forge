'use strict';

// API tokens (#58): long-lived credentials for scripts and tools, sent as
// `Authorization: Bearer rft_...`. They replace the old "loopback is admin" trust (see auth.js).
//
// A token ACTS AS the account that created it (like a GitHub personal access token): its role is
// that account's CURRENT role, read on every request, so lowering the account's role, or deleting
// the account, takes effect on its tokens at once. A token can additionally be read-only (only
// GET/HEAD/OPTIONS, no WebSocket viewer), which is the default and what a monitoring script needs.
//
// Only a SHA-256 of each token is stored (in data/api-tokens.json, 0600 like every store): the
// plain token is shown once, at creation. Tokens are 32 random bytes, so a fast hash is enough
// (unlike passwords, there is nothing to brute-force from the hash).

const crypto = require('crypto');
const path = require('path');
const { readJsonArray, writeJsonArray } = require('./jsonFileStore');

const STORE_FILE = path.join(__dirname, '..', '..', 'data', 'api-tokens.json');
const PREFIX = 'rft_';
const NAME_RE = /^[\p{L}\p{N} ._-]{1,64}$/u;
const TOUCH_EVERY_MS = 60 * 1000; // lastUsedAt is written at most once a minute per token

function hashToken(plain) {
  return crypto.createHash('sha256').update(String(plain)).digest('hex');
}

function newPlainToken() {
  return PREFIX + crypto.randomBytes(32).toString('base64url');
}

function publicView(rec) {
  const { hash, ...rest } = rec;
  return rest;
}

function list(file = STORE_FILE) {
  return readJsonArray(file).map(publicView);
}

function listForOwner(ownerId, file = STORE_FILE) {
  return list(file).filter((t) => t.ownerId === ownerId);
}

function findById(id, file = STORE_FILE) {
  const rec = readJsonArray(file).find((t) => t.id === id);
  return rec ? publicView(rec) : null;
}

// -> { token, record }. `token` is the plain token: the only time it ever leaves this module.
function create({ ownerId, ownerUsername = null, name, readOnly = true, expiresAt = null, now = Date.now() }, file = STORE_FILE) {
  if (!ownerId) throw Object.assign(new Error('A token needs an owner account'), { status: 400 });
  const cleanName = String(name || '').trim();
  if (!NAME_RE.test(cleanName)) {
    throw Object.assign(new Error('Name: 1 to 64 letters, digits, spaces, ".", "_" or "-"'), { status: 400 });
  }
  if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now)) {
    throw Object.assign(new Error('The expiry must be in the future'), { status: 400 });
  }
  const all = readJsonArray(file);
  if (all.some((t) => t.ownerId === ownerId && t.name === cleanName)) {
    throw Object.assign(new Error(`You already have a token named "${cleanName}"`), { status: 409 });
  }
  const token = newPlainToken();
  const rec = {
    id: crypto.randomBytes(8).toString('hex'),
    name: cleanName,
    ownerId,
    ownerUsername,
    readOnly: readOnly !== false,
    createdAt: now,
    expiresAt,
    lastUsedAt: null,
    hash: hashToken(token),
  };
  all.push(rec);
  writeJsonArray(file, all);
  return { token, record: publicView(rec) };
}

function revoke(id, file = STORE_FILE) {
  const all = readJsonArray(file);
  const next = all.filter((t) => t.id !== id);
  if (next.length === all.length) return false;
  writeJsonArray(file, next);
  return true;
}

// Every token of an account goes when the account goes (userStore/roleAssignments deletions).
function revokeAllOf(ownerId, file = STORE_FILE) {
  const all = readJsonArray(file);
  const next = all.filter((t) => t.ownerId !== ownerId);
  if (next.length !== all.length) writeJsonArray(file, next);
  return all.length - next.length;
}

const lastTouch = new Map();

// -> the public record of a valid, unexpired token, or null. Never throws.
function verify(plain, { now = Date.now(), file = STORE_FILE } = {}) {
  if (typeof plain !== 'string' || !plain.startsWith(PREFIX) || plain.length > 200) return null;
  const h = hashToken(plain);
  let all;
  try { all = readJsonArray(file); } catch { return null; }
  const rec = all.find((t) => t.hash.length === h.length
    && crypto.timingSafeEqual(Buffer.from(t.hash), Buffer.from(h)));
  if (!rec) return null;
  if (rec.expiresAt !== null && rec.expiresAt !== undefined && rec.expiresAt <= now) return null;
  if (now - (lastTouch.get(rec.id) || 0) >= TOUCH_EVERY_MS) {
    lastTouch.set(rec.id, now);
    try {
      const fresh = readJsonArray(file);
      const r = fresh.find((t) => t.id === rec.id);
      if (r) { r.lastUsedAt = now; writeJsonArray(file, fresh); }
    } catch { /* bookkeeping only: never fail a request over it */ }
  }
  return publicView(rec);
}

// "Authorization: Bearer <token>" -> the token, or undefined.
function readBearer(req) {
  const h = req.headers && req.headers.authorization;
  if (!h) return undefined;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(String(h));
  return m ? m[1] : undefined;
}

module.exports = {
  create, list, listForOwner, findById, revoke, revokeAllOf, verify, readBearer, hashToken,
  STORE_FILE, PREFIX,
};
