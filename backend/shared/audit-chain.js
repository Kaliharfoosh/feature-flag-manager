// Checks the audit log's hash chain (S3, migration 005_audit_hash_chain.sql).
//   npm run audit:verify                       check every row
//   npm run audit:verify -- 1234:<sha256 hex>  also check that row 1234 of the chain still has the
//                                              hash the daily summary published for it
// Exit code 0 when the chain is intact, 1 when a problem was found.
const { pool } = require('../db/pool');

// Every row whose stored hash, link or number does not fit the chain, oldest first.
// Window functions compare each row with the one before it, so the whole check is one query.
const PROBLEMS_SQL = `
  SELECT chain_seq::text, id::text, reason FROM (
    SELECT e.chain_seq, e.id,
      CASE
        WHEN e.hash IS DISTINCT FROM audit_event_hash(e.prev_hash, e)  THEN 'row changed (hash does not match)'
        WHEN lag(e.chain_seq) OVER w IS NULL AND (e.chain_seq <> 1 OR e.prev_hash IS NOT NULL)
                                                                       THEN 'rows missing at the start'
        WHEN e.chain_seq <> lag(e.chain_seq) OVER w + 1                THEN 'rows missing before this one'
        WHEN e.prev_hash IS DISTINCT FROM lag(e.hash) OVER w           THEN 'link broken (prev_hash does not match)'
      END AS reason
    FROM audit_events e
    WINDOW w AS (ORDER BY e.chain_seq)
  ) checked
  WHERE reason IS NOT NULL
  ORDER BY chain_seq
  LIMIT 100`;

// The newest row of the chain: what the daily summary publishes.
async function head(db = pool) {
  const { rows } = await db.query('SELECT chain_seq::text AS seq, hash FROM audit_events ORDER BY chain_seq DESC LIMIT 1');
  return rows[0] ? { seq: Number(rows[0].seq), hash: rows[0].hash } : { seq: 0, hash: null };
}

// anchor: { seq, hash } published earlier. Resolves { ok, rows, head, problems }.
async function verify(db = pool, { anchor } = {}) {
  const { rows: problems } = await db.query(PROBLEMS_SQL);
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM audit_events');
  const last = await head(db);
  const found = problems.map((p) => ({ seq: Number(p.chain_seq), id: Number(p.id), reason: p.reason }));
  if (anchor) {
    const { rows } = await db.query('SELECT hash FROM audit_events WHERE chain_seq = $1', [anchor.seq]);
    if (!rows[0]) found.push({ seq: anchor.seq, id: null, reason: 'published row is gone (the end of the log was cut)' });
    else if (rows[0].hash !== anchor.hash) found.push({ seq: anchor.seq, id: null, reason: 'published hash differs (the chain was rewritten)' });
  }
  return { ok: found.length === 0, rows: n, head: last, problems: found };
}

function parseAnchor(text) {
  const m = /^(\d+):([0-9a-f]{64})$/.exec(text || '');
  if (!m) throw new Error('The anchor must look like 1234:<64 hex characters> (from the daily summary).');
  return { seq: Number(m[1]), hash: m[2] };
}

module.exports = { verify, head, parseAnchor };

if (require.main === module) {
  (async () => {
    const anchor = process.argv[2] ? parseAnchor(process.argv[2]) : undefined;
    const result = await verify(pool, { anchor });
    console.log(`audit chain: ${result.rows} rows, head #${result.head.seq} ${result.head.hash ?? '(empty)'}`);
    for (const p of result.problems) console.log(`  PROBLEM at #${p.seq}${p.id ? ` (id ${p.id})` : ''}: ${p.reason}`);
    console.log(result.ok ? 'OK: the chain is intact.' : `FAILED: ${result.problems.length} problem(s).`);
    process.exitCode = result.ok ? 0 : 1;
  })().catch((err) => { console.error(err.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
