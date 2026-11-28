// SQL for the audit log, the summary card and the monitoring page (S3). No HTTP here: the
// controller validates the query string with schema.js and passes clean values in.
// Every query is scoped to one team; teamId always comes from the session, never the client.
const { pool } = require('../../db/pool');
const { encodeCursor } = require('./schema');

const EXPORT_LIMIT = 10000; // one CSV download can never pull an unbounded table into memory

// What the API returns for one event (camelCase, as in docs/api-contract.md).
function toApi(row) {
  return {
    id: Number(row.id),
    at: row.at,
    actorLabel: row.actor_label,
    actorId: row.actor_id,
    category: row.category,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    details: row.details,
    requestId: row.request_id,
  };
}

// Builds "WHERE team_id = $1 AND ..." from the validated filters. Values are always parameters.
function whereClause(teamId, filters) {
  const params = [teamId];
  const parts = ['team_id = $1'];
  const add = (sql, value) => { params.push(value); parts.push(sql.replace('?', `$${params.length}`)); };
  if (filters.actor) add('lower(actor_label) = lower(?)', filters.actor);
  if (filters.action) add('action = ?', filters.action);
  if (filters.category) add('category = ?', filters.category);
  if (filters.from) add('at >= ?', filters.from);
  if (filters.to) add('at < ?', filters.to);
  if (filters.cursor) add('id < ?::bigint', filters.cursor);
  return { sql: parts.join(' AND '), params };
}

const COLUMNS = 'id, at, actor_label, actor_id, category, action, target_type, target_id, details, request_id';

// Newest first. Keyset paging on id: no gaps or duplicates even while new events arrive.
async function listEvents(teamId, filters, db = pool) {
  const { sql, params } = whereClause(teamId, filters);
  params.push(filters.limit + 1); // one extra row tells us whether there is a next page
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM audit_events WHERE ${sql} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, filters.limit);
  const nextCursor = rows.length > filters.limit ? encodeCursor(page[page.length - 1].id) : null;
  return { items: page.map(toApi), nextCursor };
}

async function exportEvents(teamId, filters, db = pool) {
  const { sql, params } = whereClause(teamId, { ...filters, cursor: undefined });
  params.push(EXPORT_LIMIT);
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM audit_events WHERE ${sql} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(toApi);
}

// For the export limit (controller.js): this user's exports in the last `seconds`, whether one
// was already refused in that time, and how long until the oldest of them leaves the window.
// Uses audit_team_action_idx (team_id, action, at).
async function recentExports(teamId, userId, seconds, db = pool) {
  const { rows: [r] } = await db.query(
    `SELECT
       count(*) FILTER (WHERE action = 'audit.exported')::int AS exports,
       bool_or(action = 'rate_limit.hit') AS refused_already,
       ceil(extract(epoch FROM min(at) FILTER (WHERE action = 'audit.exported')
                                 + make_interval(secs => $3) - now()))::int AS retry_after
     FROM audit_events
     WHERE team_id = $1 AND actor_id = $2 AND at > now() - make_interval(secs => $3)
       AND (action = 'audit.exported' OR (action = 'rate_limit.hit' AND details->>'reason' = 'audit_export'))`,
    [teamId, userId, seconds],
  );
  return { exports: r.exports, refusedAlready: Boolean(r.refused_already), retryAfterSeconds: r.retry_after ?? seconds };
}

async function summary(teamId, days, db = pool) {
  const { rows } = await db.query(
    `SELECT
       count(*) FILTER (WHERE category = 'change')::int                          AS changes,
       count(*) FILTER (WHERE category = 'security')::int                        AS security_events,
       count(*) FILTER (WHERE action = 'login.failed')::int                      AS failed_logins,
       count(*) FILTER (WHERE category = 'change' AND details->>'env' = 'prod')::int AS prod_changes,
       (SELECT count(*) FROM alerts WHERE team_id = $1 AND status = 'open')::int AS alerts_open
     FROM audit_events
     WHERE team_id = $1 AND at > now() - make_interval(days => $2)`,
    [teamId, days],
  );
  const r = rows[0];
  return {
    days,
    changes: r.changes,
    securityEvents: r.security_events,
    failedLogins: r.failed_logins,
    prodChanges: r.prod_changes,
    alertsOpen: r.alerts_open,
  };
}

// Security dashboard. server.error is written by middleware/errors.js. A login refused by the
// rate limit is a login.failed event with details.rateLimited = true (services/auth/service.js);
// rate_limit.hit is kept for other limiters, such as the per-key limit on /evaluations.
const RATE_LIMITED = `(action = 'rate_limit.hit' OR (action = 'login.failed' AND details->>'rateLimited' = 'true'))`;
async function monitoring(teamId, hours, db = pool) {
  const window = [teamId, hours];
  const since = 'at > now() - make_interval(hours => $2)';

  const totals = db.query(
    `SELECT
       count(*) FILTER (WHERE action = 'login.failed')::int   AS failed_logins,
       count(*) FILTER (WHERE action = 'access.denied')::int  AS forbidden,
       count(*) FILTER (WHERE action = 'bot_check.failed')::int AS bot_check_failures,
       count(*) FILTER (WHERE action = 'server.error')::int   AS server_errors,
       count(*) FILTER (WHERE ${RATE_LIMITED})::int AS rate_limited,
       (SELECT count(*) FROM alerts
         WHERE team_id = $1 AND status = 'failed'
           AND updated_at > now() - make_interval(hours => $2))::int AS alert_failures
     FROM audit_events
     WHERE team_id = $1 AND category = 'security' AND ${since}`,
    window,
  );

  const topIps = db.query(
    `SELECT ip, count(*)::int AS count
       FROM audit_events
      WHERE team_id = $1 AND action = 'login.failed' AND ip IS NOT NULL AND ${since}
      GROUP BY ip ORDER BY count DESC, ip LIMIT 5`,
    window,
  );

  // The endpoints most often refused with 403 (access.denied records method and path), so an
  // Admin sees what an attacker or a confused Developer was trying to reach.
  const topEndpoints = db.query(
    `SELECT concat_ws(' ', details->>'method', details->>'path') AS endpoint, count(*)::int AS count
       FROM audit_events
      WHERE team_id = $1 AND action = 'access.denied' AND ${since}
      GROUP BY 1 ORDER BY count DESC, endpoint LIMIT 6`,
    window,
  );

  // Security events that belong to NO team: a failed login with an email that does not exist,
  // a failed bot check or a server error from someone not signed in. Without this, credential
  // stuffing with made-up emails would never show on any dashboard. Counts only: no IPs or
  // details, because these requests could come from anyone (including another team's users).
  const unattributed = db.query(
    `SELECT
       count(*) FILTER (WHERE action = 'login.failed')::int     AS failed_logins,
       count(*) FILTER (WHERE action = 'bot_check.failed')::int AS bot_check_failures,
       count(*) FILTER (WHERE action = 'server.error')::int     AS server_errors
     FROM audit_events
     WHERE team_id IS NULL AND category = 'security' AND at > now() - make_interval(hours => $1)`,
    [hours],
  );

  // One point per bucket, including empty ones, so the chart has no holes. 5-minute buckets for
  // 1 hour (a burst shows its shape), hourly for 24 hours, 6-hourly for 7 days (28 readable
  // columns instead of 168 hair-thin ones).
  // In the series, a login refused by the lockout counts as a failed login only, and
  // rate_limited is the API-key limiter (rate_limit.hit), so a stacked column never counts one
  // request twice. (The rateLimited TOTAL above includes both kinds.)
  const bucketMinutes = hours <= 1 ? 5 : hours <= 24 ? 60 : 360;
  const buckets = Math.ceil((hours * 60) / bucketMinutes);
  const series = db.query(
    `SELECT h.hour,
            count(e.id) FILTER (WHERE e.action = 'login.failed')::int  AS failed_logins,
            count(e.id) FILTER (WHERE e.action = 'access.denied')::int AS forbidden,
            count(e.id) FILTER (WHERE e.action = 'server.error')::int  AS server_errors,
            count(e.id) FILTER (WHERE e.action = 'bot_check.failed')::int AS bot_check_failures,
            count(e.id) FILTER (WHERE e.action = 'rate_limit.hit')::int   AS rate_limited
       FROM generate_series(
              date_bin(make_interval(mins => $2), now(), timestamptz '2000-01-01 00:00:00+00') - make_interval(mins => $2 * ($3 - 1)),
              date_bin(make_interval(mins => $2), now(), timestamptz '2000-01-01 00:00:00+00'),
              make_interval(mins => $2)) AS h(hour)
       LEFT JOIN audit_events e
              ON e.team_id = $1 AND e.category = 'security'
             AND e.at >= h.hour AND e.at < h.hour + make_interval(mins => $2)
      GROUP BY h.hour ORDER BY h.hour`,
    [teamId, bucketMinutes, buckets],
  );

  const [t, ips, ends, u, s] = await Promise.all([totals, topIps, topEndpoints, unattributed, series]);
  const n = u.rows[0];
  const r = t.rows[0];
  return {
    hours,
    bucketMinutes,
    failedLogins: r.failed_logins,
    forbidden: r.forbidden,
    botCheckFailures: r.bot_check_failures,
    serverErrors: r.server_errors,
    rateLimited: r.rate_limited,
    alertFailures: r.alert_failures,
    topFailedLoginIps: ips.rows,
    topRefusedEndpoints: ends.rows,
    unattributed: { failedLogins: n.failed_logins, botCheckFailures: n.bot_check_failures, serverErrors: n.server_errors },
    series: s.rows.map((row) => ({
      hour: row.hour,
      failedLogins: row.failed_logins,
      forbidden: row.forbidden,
      serverErrors: row.server_errors,
      botCheckFailures: row.bot_check_failures,
      rateLimited: row.rate_limited,
    })),
  };
}

// Daily operations summary (EventBridge Scheduler -> ffm-alert-worker -> SNS ffm-ops-alerts).
// All teams together, because it goes to the operators' topic, never to a team. Counts only:
// no emails, IPs or flag names.
async function platformSummary(hours = 24, db = pool) {
  const { rows: [r] } = await db.query(
    `SELECT
       count(*) FILTER (WHERE action = 'login.failed')::int     AS failed_logins,
       count(*) FILTER (WHERE action = 'bot_check.failed')::int AS bot_check_failures,
       count(*) FILTER (WHERE action = 'access.denied')::int    AS forbidden,
       count(*) FILTER (WHERE action = 'server.error')::int     AS server_errors,
       count(*) FILTER (WHERE ${RATE_LIMITED})::int             AS rate_limited,
       count(*) FILTER (WHERE category = 'change')::int         AS changes,
       count(*) FILTER (WHERE category = 'change' AND details->>'env' = 'prod')::int AS prod_changes,
       (SELECT count(*) FROM alerts WHERE created_at > now() - make_interval(hours => $1))::int AS alerts_raised,
       (SELECT count(*) FROM alerts WHERE status = 'sent'
          AND created_at > now() - make_interval(hours => $1))::int AS alerts_sent,
       (SELECT count(*) FROM alerts WHERE status = 'failed')::int AS alerts_failed_now
     FROM audit_events
     WHERE at > now() - make_interval(hours => $1)`,
    [hours],
  );
  return {
    hours,
    failedLogins: r.failed_logins,
    botCheckFailures: r.bot_check_failures,
    forbidden: r.forbidden,
    serverErrors: r.server_errors,
    rateLimited: r.rate_limited,
    changes: r.changes,
    prodChanges: r.prod_changes,
    alertsRaised: r.alerts_raised,
    alertsSent: r.alerts_sent,
    alertsFailedNow: r.alerts_failed_now,
  };
}

module.exports = { listEvents, exportEvents, recentExports, summary, monitoring, platformSummary, toApi, EXPORT_LIMIT };
