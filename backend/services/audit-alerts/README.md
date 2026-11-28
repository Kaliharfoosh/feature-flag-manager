Audit and Monitoring (S3, Ebrahim): `routes.js` (method + path), `controller.js` (validate, status codes), `schema.js` (query-string validation), `query.js` (SQL for audit, summary, monitoring), `csv.js` (export with formula-injection protection), `alerts.js` (alert rules, called by `shared/audit.js`), `github.js` (data and integration, no HTTP), `queue.js` (the SQS outbox, on when `ALERTS_QUEUE_URL` is set), `worker.js` (what `backend/lambdas/alert-worker.js` does with each SQS message, plus the scheduled sweeper and daily summary), `__tests__/`.
Endpoints: /audit, /audit/summary, /audit/export.csv, /monitoring, /alert-rules, /alerts, /alerts/:auditId/github-issue, /alerts/dead-letters, /alerts/dead-letters/replay.

Tamper evidence: migration `005_audit_hash_chain.sql` links every audit row to the one before it with SHA-256 (`backend/shared/audit-chain.js`). Check it with `npm run audit:verify`, or `npm run audit:verify -- <seq>:<hash>` with the "Audit chain head" line from a daily summary, which also shows whether the end of the log was cut or the chain rewritten.

GitHub issues never contain a full email address: `github.js` masks them as `a*** at acme.test`.
