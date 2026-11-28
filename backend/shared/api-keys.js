// API key helpers, shared by two services:
//   newKey(env)  -> S1's /keys routes (create a key; the raw key is shown ONCE)
//   hashKey(raw) -> S2's /evaluations (look the key up by its hash)
// The raw key is never stored. api_keys.key_hash holds HMAC-SHA256(pepper, raw key).
//
// The pepper (API_KEY_PEPPER) is a long random secret kept OUTSIDE the database: a Vercel
// environment variable, and on Floci a value in the function's Secrets Manager secret. Someone
// who steals a copy of the database gets hashes they cannot check guesses against, because the
// pepper is not in it. With plain SHA-256 (before 28 Nov) anyone could hash a guessed key and
// compare. Keys created before the pepper are upgraded on their next use (legacyHashKey and
// evaluations.findKey); api_keys.key_hash_alg says which kind each row holds.
const crypto = require('node:crypto');

// Same length for every env, so the display prefix is always "ffm_xxx_" + 6 random characters.
// shared/audit.js redacts anything that looks like ffm_(dev|stg|prd)_..., so keep these codes.
const ENV_CODE = Object.freeze({ dev: 'dev', staging: 'stg', prod: 'prd' });
const PREFIX_LENGTH = 14; // "ffm_stg_" (8) + 6 random characters

const MIN_PEPPER_LENGTH = 32;
// Jest only (NODE_ENV=test), so unit tests run without a .env. Never used anywhere else.
const TEST_PEPPER = 'jest-only-pepper-never-used-outside-tests-0000';

// Thrown when the pepper is missing or too short. Callers fail closed: no key is accepted.
class PepperMissingError extends Error {
  constructor() {
    super(`API_KEY_PEPPER is not set (or shorter than ${MIN_PEPPER_LENGTH} characters).`);
    this.name = 'PepperMissingError';
    this.code = 'PEPPER_MISSING';
  }
}

function pepper() {
  const value = process.env.API_KEY_PEPPER;
  if (value && value.length >= MIN_PEPPER_LENGTH) return value;
  if (!value && process.env.NODE_ENV === 'test') return TEST_PEPPER;
  throw new PepperMissingError();
}

// What is stored for every key created from now on.
function hashKey(raw) {
  return crypto.createHmac('sha256', pepper()).update(raw).digest('hex');
}

// The old way (plain SHA-256). Only used to find a key created before the pepper, once,
// so its row can be rewritten with hashKey(). Never used for new keys.
function legacyHashKey(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function newKey(env) {
  const code = ENV_CODE[env];
  if (!code) throw new TypeError('newKey() needs env: dev, staging or prod');
  // base64url has no "+" or "/", so the key is safe in a header. Retry the rare key whose
  // first 6 random characters contain "-" or "_" so the prefix stays letters and digits only.
  let raw;
  do {
    raw = `ffm_${code}_${crypto.randomBytes(24).toString('base64url')}`;
  } while (!/^[A-Za-z0-9]{6}$/.test(raw.slice(8, PREFIX_LENGTH)));
  return { raw, prefix: raw.slice(0, PREFIX_LENGTH), keyHash: hashKey(raw) };
}

// Reads "Authorization: Bearer <key>". Returns the raw key, or null when it is missing or
// does not look like one of our keys (so we never hash and look up random junk).
const KEY_SHAPE = /^ffm_(dev|stg|prd)_[A-Za-z0-9_-]{20,100}$/;
function readBearer(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match || !KEY_SHAPE.test(match[1])) return null;
  return match[1];
}

module.exports = {
  ENV_CODE, PREFIX_LENGTH, MIN_PEPPER_LENGTH, PepperMissingError, newKey, hashKey, legacyHashKey, readBearer,
};
