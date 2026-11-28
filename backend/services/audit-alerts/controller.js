// HTTP layer for Audit and Monitoring (S3): validate with schema.js, call query.js / alerts.js,
// pick the status code. The team always comes from the session (req.user.teamId), never the client.
const { pool } = require('../../db/pool');
const schema = require('./schema');
const query = require('./query');
const alerts = require('./alerts');
const csv = require('./csv');
const github = require('./github');
const queue = require('./queue');
const audit = require('../../shared/audit');

// Security events (failed logins, refused requests, exports, IPs of attackers' targets) are for
// Admins. A Developer reads the change history only: asking for category=security is a 403,
// recorded like any other refusal, and with no category the list is limited to changes (ST-27).
async function scopeToRole(req, filters) {
  if (req.user.role === 'admin') return filters;
  if (filters.category === 'security') {
    await audit.recordSecurity(req, 'access.denied', {
      method: req.method, path: req.originalUrl.split('?')[0], requiredRole: 'admin',
    });
    throw Object.assign(new Error('Only Admins can read security events.'), { status: 403, code: 'FORBIDDEN' });
  }
  return { ...filters, category: 'change' };
}

async function listAudit(req, res) {
  const filters = await scopeToRole(req, schema.parseAuditList(req.query));
  res.json(await query.listEvents(req.user.teamId, filters));
}

const SECURITY_COUNTS = ['securityEvents', 'failedLogins'];

async function auditSummary(req, res) {
  const { days } = schema.parseSummary(req.query);
  const counts = await query.summary(req.user.teamId, days);
  if (req.user.role !== 'admin') for (const key of SECURITY_COUNTS) delete counts[key];
  res.json(counts);
}

// At most EXPORT_LIMIT exports per Admin per minute, counted from the audit.exported rows below, so
// the limit holds across every Vercel instance and Lambda without a table of its own. A stolen
// session can still export, but not scrape the log over and over. The first refusal in a minute
// is recorded as rate_limit.hit (counted on the Monitoring page); the rest are not, so a script
// hammering the endpoint cannot flood the log (ST-28).
async function refuseIfExportingTooOften(req, res) {
  const recent = await query.recentExports(req.user.teamId, req.user.id, EXPORT_WINDOW_SECONDS);
  if (recent.exports < EXPORT_LIMIT) return;
  if (!recent.refusedAlready) {
    await audit.recordSecurity(req, 'rate_limit.hit', { reason: 'audit_export', count: EXPORT_LIMIT });
  }
  res.set('Retry-After', String(Math.max(1, recent.retryAfterSeconds)));
  throw Object.assign(new Error(`Too many exports (limit ${EXPORT_LIMIT} per minute). Try again shortly.`), {
    status: 429, code: 'RATE_LIMITED',
  });
}

const EXPORT_LIMIT = 5;
const EXPORT_WINDOW_SECONDS = 60;

// A bulk read of the log is itself recorded (audit.exported, a security event), and before the file
// is sent: if that row cannot be written the export fails with 500, so no export goes untraced.
async function exportAudit(req, res) {
  const filters = schema.parseAuditExport(req.query);
  await refuseIfExportingTooOften(req, res);
  const events = await query.exportEvents(req.user.teamId, filters);
  const details = { count: events.length };
  if (filters.from) details.from = filters.from.toISOString();
  if (filters.to) details.to = filters.to.toISOString();
  if (filters.category) details.category = filters.category;
  await audit.record(pool, req, { category: 'security', action: 'audit.exported', targetType: 'audit_log', details });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${csv.filename(filters)}"`);
  res.send(csv.toCsv(events));
}

async function monitoring(req, res) {
  const { hours } = schema.parseMonitoring(req.query);
  res.json(await query.monitoring(req.user.teamId, hours));
}

async function getAlertRules(req, res) {
  res.json({ rules: await alerts.getRules(pool, req.user.teamId) });
}

// The rule change and its alert_rules.updated audit row (and any alerts_disabled alert) commit
// together or not at all.
async function putAlertRules(req, res) {
  const { rules } = schema.parseAlertRules(req.body);
  const client = await pool.connect();
  let releaseError;
  try {
    await client.query('BEGIN');
    const { after } = await alerts.updateRules(client, req, rules);
    await client.query('COMMIT');
    // Turning a rule off raises an alerts_disabled alert (alerts.js): send it now, like any change.
    await github.deliverPending(req);
    res.json({ rules: after });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (failure) { releaseError = failure; }
    throw err;
  } finally {
    client.release(releaseError);
  }
}

async function listAlerts(req, res) {
  res.json({ items: await github.listAlerts(req.user.teamId) });
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409, code: 'CONFLICT' });
}

// Creates the GitHub issue for the alert raised by one audit event, or retries a failed one.
// 201 when an issue was created now, 200 when it already existed, 502 when GitHub failed
// (the alert stays "failed" with lastError, ready for another retry).
async function createGithubIssue(req, res) {
  const auditId = schema.parseAuditId(req.params.auditId);
  const alert = await github.findAlertForEvent(req.user.teamId, auditId);
  if (!alert) throw Object.assign(new Error('No alert for that audit event.'), { status: 404, code: 'NOT_FOUND' });
  if (alert.status === 'sent') return res.status(200).json(github.toApi(alert));

  // Floci: this function cannot read the GitHub token (only ffm-alert-worker can), so the retry
  // goes through the outbox. 202: queued; the worker opens the issue in a few seconds.
  if (queue.enabled()) {
    await queue.enqueue(alert.id);
    await audit.record(pool, req, {
      action: 'alert.issue_requested', targetType: 'alert', targetId: alert.id,
      details: { rule: alert.rule, status: 'queued' },
    });
    return res.status(202).json(github.toApi(alert));
  }

  let sent;
  let failure;
  try {
    sent = await github.deliver(alert.id);
  } catch (err) {
    failure = err;
  }
  // The request is an Admin write, so it is audited whatever GitHub answered.
  await audit.record(pool, req, {
    action: 'alert.issue_requested', targetType: 'alert', targetId: alert.id,
    details: { rule: alert.rule, status: failure ? 'failed' : (sent ? 'sent' : 'sending') },
  });
  if (failure) throw failure;
  if (!sent) throw conflict('This alert is being sent right now. Reload in a moment.');
  res.status(201).json(github.toApi(sent));
}

// The team's alerts in the dead-letter queue (failed 3 times in the worker). On Vercel there is
// no queue: { enabled: false }.
async function deadLetters(req, res) {
  if (!queue.deadLettersEnabled()) return res.json({ enabled: false, deadLetters: 0, complete: true });
  const { deadLetters: count, complete } = await queue.scanDeadLetters({
    ownedBy: (ids) => github.alertIdsOfTeam(req.user.teamId, ids),
  });
  res.json({ enabled: true, deadLetters: count, complete });
}

// Puts the team's dead letters back on the main queue for another 3 tries. Audited as
// alert.replayed with the number moved.
async function replayDeadLetters(req, res) {
  if (!queue.deadLettersEnabled()) throw conflict('This deployment sends alerts directly; there is no dead-letter queue.');
  const { replayed, complete } = await queue.scanDeadLetters({
    replay: true,
    ownedBy: (ids) => github.alertIdsOfTeam(req.user.teamId, ids),
  });
  await audit.record(pool, req, { action: 'alert.replayed', targetType: 'alert', details: { count: replayed } });
  res.json({ replayed, complete });
}

module.exports = {
  listAudit, auditSummary, exportAudit, monitoring, getAlertRules, putAlertRules,
  listAlerts, createGithubIssue, deadLetters, replayDeadLetters, EXPORT_LIMIT,
};
