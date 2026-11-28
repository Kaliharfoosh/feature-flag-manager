// ST-25: the audit log's hash chain (migration 005) against a real database.
// Tampering needs the owner role (the app role cannot UPDATE or DELETE audit rows at all, ST-10),
// so this uses DATABASE_URL_MIGRATE when it is set (CI) and DATABASE_URL otherwise.
// Every test runs in a transaction that is rolled back, so nothing is left behind.
const { Client } = require('pg');
const audit = require('../audit');
const chain = require('../audit-chain');

const url = process.env.DATABASE_URL_MIGRATE || process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb('ST-25 audit hash chain', () => {
  let client;
  let other;
  const req = { id: 'chain-test', ip: '203.0.113.9', user: { id: null, email: 'admin@it.test', teamId: null } };
  const add = (name) => audit.record(client, req, { action: 'flag.created', targetType: 'flag', details: { name } });
  const row = async (id) => (await client.query('SELECT chain_seq::int AS seq, prev_hash, hash FROM audit_events WHERE id = $1', [id])).rows[0];

  beforeAll(async () => {
    client = new Client({ connectionString: url });
    other = new Client({ connectionString: url });
    await client.connect();
    await other.connect();
  });
  afterAll(async () => {
    await client.end();
    await other.end();
    await require('../../db/pool').pool.end();
  });
  beforeEach(() => client.query('BEGIN'));
  afterEach(() => client.query('ROLLBACK'));

  test('each new row links to the one before it, and the chain checks out', async () => {
    const a = await add('one');
    const b = await add('two');
    const ra = await row(a.id);
    const rb = await row(b.id);
    expect(rb.seq).toBe(ra.seq + 1);
    expect(rb.prev_hash).toBe(ra.hash);
    expect(rb.hash).toMatch(/^[0-9a-f]{64}$/);
    const result = await chain.verify(client);
    expect(result).toMatchObject({ ok: true, problems: [], head: { seq: rb.seq, hash: rb.hash } });
  });

  test('the caller cannot choose the chain values', async () => {
    const { rows: [r] } = await client.query(
      `INSERT INTO audit_events (actor_label, category, action, chain_seq, prev_hash, hash)
       VALUES ('x', 'change', 'flag.created', 999999, 'fake', 'fake') RETURNING chain_seq, hash`,
    );
    expect(r.hash).not.toBe('fake');
    expect((await chain.verify(client)).ok).toBe(true);
  });

  test('an edited row is found', async () => {
    await add('one');
    const b = await add('two');
    await add('three');
    await client.query(`UPDATE audit_events SET details = '{"name":"edited"}' WHERE id = $1`, [b.id]);
    const { seq } = await row(b.id);
    const result = await chain.verify(client);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([{ seq, id: b.id, reason: 'row changed (hash does not match)' }]);
  });

  test('a deleted row is found', async () => {
    await add('one');
    const b = await add('two');
    const c = await add('three');
    await client.query('DELETE FROM audit_events WHERE id = $1', [b.id]);
    const result = await chain.verify(client);
    expect(result.problems).toEqual([{ seq: (await row(c.id)).seq, id: c.id, reason: 'rows missing before this one' }]);
  });

  test('a cut end or a rewritten chain is found with the published head', async () => {
    await add('one');
    const published = await chain.head(client);
    expect((await chain.verify(client, { anchor: published })).ok).toBe(true);

    expect((await chain.verify(client, { anchor: { ...published, hash: '0'.repeat(64) } })).problems)
      .toEqual([{ seq: published.seq, id: null, reason: 'published hash differs (the chain was rewritten)' }]);

    await client.query('DELETE FROM audit_events WHERE chain_seq = $1', [published.seq]);
    expect((await chain.verify(client, { anchor: published })).problems)
      .toEqual([{ seq: published.seq, id: null, reason: 'published row is gone (the end of the log was cut)' }]);
  });

  test('two writers at once never fork the chain, and a rollback leaves no gap', async () => {
    const before = await chain.head(client);
    await add('first writer');
    await other.query('BEGIN');
    try {
      let done = false;
      const second = other.query(
        "INSERT INTO audit_events (actor_label, category, action) VALUES ('y', 'change', 'flag.created') RETURNING chain_seq::int AS seq, prev_hash",
      ).then((r) => { done = true; return r.rows[0]; });
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(done).toBe(false); // waits for the first writer's transaction
      await client.query('ROLLBACK');
      const r = await second;
      expect(r).toEqual({ seq: before.seq + 1, prev_hash: before.hash }); // takes the freed place
    } finally {
      await other.query('ROLLBACK');
      await client.query('BEGIN'); // for afterEach
    }
  });

  test('parseAnchor accepts the daily summary format only', () => {
    const hash = 'a'.repeat(64);
    expect(chain.parseAnchor(`12:${hash}`)).toEqual({ seq: 12, hash });
    expect(() => chain.parseAnchor('12:abc')).toThrow(/anchor/);
  });
});
