// API keys are stored as HMAC-SHA256(API_KEY_PEPPER, raw key), not plain SHA-256.
// Without the pepper, a stolen copy of api_keys cannot be used to check guessed keys.
const crypto = require('node:crypto');
const { newKey, hashKey, legacyHashKey, PepperMissingError, MIN_PEPPER_LENGTH } = require('../api-keys');

const PEPPER_A = 'a'.repeat(MIN_PEPPER_LENGTH);
const PEPPER_B = 'b'.repeat(MIN_PEPPER_LENGTH);
const raw = newKey('staging').raw;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const saved = { pepper: process.env.API_KEY_PEPPER, nodeEnv: process.env.NODE_ENV };
afterEach(() => {
  if (saved.pepper === undefined) delete process.env.API_KEY_PEPPER; else process.env.API_KEY_PEPPER = saved.pepper;
  process.env.NODE_ENV = saved.nodeEnv;
});

test('the stored hash is HMAC-SHA256 with the pepper, not plain SHA-256', () => {
  process.env.API_KEY_PEPPER = PEPPER_A;
  expect(hashKey(raw)).toBe(crypto.createHmac('sha256', PEPPER_A).update(raw).digest('hex'));
  expect(hashKey(raw)).not.toBe(sha256(raw));
  expect(hashKey(raw)).toMatch(/^[0-9a-f]{64}$/);
});

test('someone without the pepper cannot reproduce the hash (a different pepper gives a different hash)', () => {
  process.env.API_KEY_PEPPER = PEPPER_A;
  const withA = hashKey(raw);
  process.env.API_KEY_PEPPER = PEPPER_B;
  expect(hashKey(raw)).not.toBe(withA);
});

test('the same key and pepper always give the same hash (so the lookup works)', () => {
  process.env.API_KEY_PEPPER = PEPPER_A;
  expect(hashKey(raw)).toBe(hashKey(raw));
});

test('newKey() stores the peppered hash', () => {
  process.env.API_KEY_PEPPER = PEPPER_A;
  const key = newKey('prod');
  expect(key.keyHash).toBe(hashKey(key.raw));
  expect(key.keyHash).not.toBe(sha256(key.raw));
});

test('legacyHashKey() is the old plain SHA-256, kept only to find keys made before the pepper', () => {
  expect(legacyHashKey(raw)).toBe(sha256(raw));
});

test.each([
  ['missing', undefined],
  ['too short', 'x'.repeat(MIN_PEPPER_LENGTH - 1)],
])('outside tests, a %s pepper is refused: no hash at all (fail closed)', (_, value) => {
  process.env.NODE_ENV = 'production';
  if (value === undefined) delete process.env.API_KEY_PEPPER; else process.env.API_KEY_PEPPER = value;
  expect(() => hashKey(raw)).toThrow(PepperMissingError);
  expect(() => newKey('staging')).toThrow(PepperMissingError);
});

test('development is not exempt either: only Jest has a built-in test pepper', () => {
  process.env.NODE_ENV = 'development';
  delete process.env.API_KEY_PEPPER;
  expect(() => hashKey(raw)).toThrow(/API_KEY_PEPPER is not set/);
});
