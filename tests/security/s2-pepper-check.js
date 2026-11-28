// S2 evidence: API keys are stored as HMAC-SHA256(API_KEY_PEPPER, key), not plain SHA-256.
// Read-only. Never prints a key, a hash or the pepper: only key prefixes, true/false and counts.
//
//   1. Which hash kind every api_keys row holds (key_hash_alg), and how many are still old.
//   2. For the keys in .env.envcheck (dev, staging, prod): is the stored value
//      HMAC-SHA256(pepper from .env, key)? Is it still plain SHA-256? Run after the live site has
//      used them, this proves Vercel's pepper is the same as the one in .env.
//   3. Optional (give the Floci API Gateway address): the same keys through Floci. They can only
//      work there if Floci's pepper (in Secrets Manager) is the same too. A made-up key must be 401.
//
// Usage (repo root):
//   node --env-file=.env --env-file=.env.envcheck tests/security/s2-pepper-check.js [floci-api-url]
// Needs DATABASE_URL_APP (the limited ffm_app login) and API_KEY_PEPPER in .env, and
// FFM_KEY_DEV / FFM_KEY_STAGING / FFM_KEY_PROD in .env.envcheck.
const crypto = require('node:crypto');
const { Client } = require('pg');

const FLOCI = (process.argv[2] || '').replace(/\/+$/, '');
const keys = { dev: process.env.FFM_KEY_DEV, staging: process.env.FFM_KEY_STAGING, prod: process.env.FFM_KEY_PROD };

(async () => {
  const pepper = process.env.API_KEY_PEPPER;
  if (!process.env.DATABASE_URL_APP || !pepper) throw new Error('Run with --env-file=.env (DATABASE_URL_APP and API_KEY_PEPPER).');
  const db = new Client({ connectionString: process.env.DATABASE_URL_APP });
  await db.connect();
  try {
    console.log('1. api_keys rows by hash kind');
    const { rows } = await db.query(`SELECT env, prefix, key_hash_alg, revoked_at IS NOT NULL AS revoked,
      to_char(last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS last_used_utc
      FROM api_keys ORDER BY revoked, env, prefix`);
    console.table(rows);
    const { rows: sum } = await db.query(`SELECT key_hash_alg, count(*)::int AS keys,
      count(*) FILTER (WHERE revoked_at IS NULL)::int AS active FROM api_keys GROUP BY 1 ORDER BY 1`);
    console.table(sum);

    console.log('2. Stored value vs HMAC-SHA256(pepper from .env, key)');
    for (const [env, raw] of Object.entries(keys)) {
      if (!raw) { console.log(`${env.padEnd(8)} (no key in .env.envcheck)`); continue; }
      const { rows: [row] } = await db.query('SELECT key_hash, key_hash_alg FROM api_keys WHERE prefix = $1', [raw.slice(0, 14)]);
      if (!row) { console.log(`${env.padEnd(8)} ${raw.slice(0, 14)}  not in the database`); continue; }
      const hmac = crypto.createHmac('sha256', pepper).update(raw).digest('hex');
      const plain = crypto.createHash('sha256').update(raw).digest('hex');
      console.log(`${env.padEnd(8)} ${raw.slice(0, 14)}  alg=${row.key_hash_alg.padEnd(11)}  stored == HMAC(.env pepper): ${row.key_hash === hmac}  stored == plain SHA-256: ${row.key_hash === plain}`);
    }
  } finally {
    await db.end();
  }

  if (FLOCI) {
    console.log(`\n3. Same keys through Floci (${FLOCI}) -> POST /api/v1/evaluations gift-wrap for u-981`);
    const list = [...Object.entries(keys).filter(([, k]) => k), ['made-up', `ffm_stg_${crypto.randomBytes(24).toString('base64url')}`]];
    for (const [label, key] of list) {
      const res = await fetch(`${FLOCI}/api/v1/evaluations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ flagKey: 'gift-wrap', userId: 'u-981' }),
      });
      const body = await res.json().catch(() => ({}));
      console.log(`${label.padEnd(8)} ${key.slice(0, 14)}…  ${res.status}  served by: ${res.headers.get('x-served-by')}  ${body.error ? body.error.code : `env=${body.env} enabled=${body.enabled}`}`);
    }
  }
})().catch((err) => { console.error(err.message); process.exitCode = 1; });
