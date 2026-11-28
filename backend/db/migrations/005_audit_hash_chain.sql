-- Tamper evidence for the audit log (S3). grants.sql already stops the application role from
-- changing or deleting audit rows; this makes a change by anyone else, including the database
-- owner, show up when the chain is checked (npm run audit:verify, backend/shared/audit-chain.js).
--
-- Every row gets a place in one chain (chain_seq 1, 2, 3 ...), the hash of the row before it
-- (prev_hash, NULL for the first row) and its own hash:
--   hash = sha256(prev_hash | chain_seq | id | at | team_id | actor_id | actor_label | category
--                 | action | target_type | target_id | details | request_id | ip)
-- Editing a row changes its hash; deleting one leaves a gap in chain_seq and a prev_hash that no
-- longer matches. Rewriting the whole chain is caught by comparing with a hash published earlier:
-- the daily summary (worker.js) sends the latest chain_seq and hash to SNS every morning.

ALTER TABLE audit_events
  ADD COLUMN chain_seq bigint,
  ADD COLUMN prev_hash text,
  ADD COLUMN hash      text;

-- One definition of the hash, used by the trigger, the backfill below and the checker.
-- quote_nullable() keeps NULL and '' apart, and the unit separator keeps fields apart.
-- The time is hashed as epoch seconds, so the DateStyle and TimeZone settings never matter.
CREATE FUNCTION audit_event_hash(prev text, e audit_events) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws(E'\x1f',
    quote_nullable(prev), e.chain_seq::text, e.id::text, extract(epoch FROM e.at)::text,
    quote_nullable(e.team_id::text), quote_nullable(e.actor_id::text), quote_nullable(e.actor_label),
    quote_nullable(e.category), quote_nullable(e.action), quote_nullable(e.target_type),
    quote_nullable(e.target_id), quote_nullable(e.details::text), quote_nullable(e.request_id),
    quote_nullable(e.ip)), 'UTF8')), 'hex')
$$;

-- Existing rows, oldest first.
DO $$
DECLARE
  r audit_events;
  prev text := NULL;
  n bigint := 0;
BEGIN
  FOR r IN SELECT * FROM audit_events ORDER BY id LOOP
    n := n + 1;
    r.chain_seq := n;
    r.prev_hash := prev;
    r.hash := audit_event_hash(prev, r);
    UPDATE audit_events SET chain_seq = r.chain_seq, prev_hash = r.prev_hash, hash = r.hash WHERE id = r.id;
    prev := r.hash;
  END LOOP;
END
$$;

ALTER TABLE audit_events ALTER COLUMN chain_seq SET NOT NULL, ALTER COLUMN hash SET NOT NULL;
CREATE UNIQUE INDEX audit_chain_seq_idx ON audit_events (chain_seq); -- a fork cannot be stored

-- New rows: the trigger links each insert to the latest row. The advisory lock lets one
-- transaction at a time add to the chain and is held until it commits or rolls back, so two
-- inserts can never link to the same row, and a rolled-back insert leaves no gap.
-- Whatever the caller puts in chain_seq, prev_hash or hash is overwritten.
CREATE FUNCTION audit_events_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  last_seq bigint;
  last_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ffm.audit_events.chain'));
  SELECT chain_seq, hash INTO last_seq, last_hash FROM audit_events ORDER BY chain_seq DESC LIMIT 1;
  NEW.chain_seq := coalesce(last_seq, 0) + 1;
  NEW.prev_hash := last_hash;
  NEW.hash := audit_event_hash(NEW.prev_hash, NEW);
  RETURN NEW;
END
$$;

CREATE TRIGGER audit_events_chain BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_chain();
