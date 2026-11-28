-- API keys are now stored as HMAC-SHA256(API_KEY_PEPPER, raw key) instead of plain SHA-256
-- (shared/api-keys.js). key_hash_alg says which kind each row holds:
--   sha256       a key created before the pepper; rewritten on its next use (evaluations.findKey)
--   hmac-sha256  every key created from now on, and every old key after its first use
-- Existing rows get 'sha256'; the default then changes so new rows are 'hmac-sha256' without
-- any change to the code that creates keys.
ALTER TABLE api_keys ADD COLUMN key_hash_alg text NOT NULL DEFAULT 'sha256'
  CHECK (key_hash_alg IN ('sha256', 'hmac-sha256'));
ALTER TABLE api_keys ALTER COLUMN key_hash_alg SET DEFAULT 'hmac-sha256';
