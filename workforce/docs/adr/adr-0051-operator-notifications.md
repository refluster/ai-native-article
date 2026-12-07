# ADR-0051 — Operator notifications: one writer, a `NOTIFICATION#` row family, e-mail for errors through the alarm topic

- **Status**: Accepted
- **Date**: 2026-12-05
- **Deciders**: operator
- **Epics**: — (follow-up issue #932; ML-041)

## Context

The `podcast-script` cadence failed on 18 consecutive daily fires (its write
guard threw on an unreachable source URL) and nobody was told. Every failure
was recorded — an EXEC row with `status: throw` and the error text, under
agent `rhys` on GSI1 — but a ledger row reaches no one: the operator has to
go and look. `podcast-pipeline.yml` stayed green because "nothing to publish"
was a success. #931 made the picker step past unreachable articles and #933
made the pipeline exit 4 on a stalled queue; #932 lists what was still
missing: a path from "a failure was recorded" to "the operator knows".

Where run outcomes are recorded server-side: every EXEC row goes through
`shared/project.ts:appendExecution`. Failed rows come from the CCR write-back
(`POST /agents/{slug}/engagements`, `status: throw` — the `rhys` case), the
orchestrator's dispatch failures (#650 prep errors, FU-031 batch-POST
errors), and `tools-api` (interactive tool runs).

## Decision

1. **One writer.** `workforce/lambdas/shared/notify.ts:notify()` records a
   notification and, for severity `error`, publishes it to the existing
   `WfAlarmTopic` (the operator's e-mail subscription). The e-mail carries
   title, severity, source, agent and the console link only — **never the
   body**, which can hold raw error text; the full text stays in the console
   row behind AWS_IAM. `notify` never throws and is time-bounded (3 s overall;
   the SNS client makes one attempt with short timeouts), so a hot path such
   as `POST /agents/{slug}/engagements` (10 s Lambda timeout) cannot time out
   because of it. A failure to notify is logged as `wf_notify_failed` /
   `wf_notify_email_failed`, ticks the `WfNotifyFailures` metric
   (`Workforce/Notify`) and `WfNotifyFailuresAlarm` e-mails the operator —
   the notifier's own failure is noticed. (A metric emitted from the code, not
   a log metric filter: the Lambda log groups are not declared in the stack
   and their `/aws/lambda/…` names cannot pass the R-N7 `*Name` lint.)
2. **Row family** (`data-model.md` "Notification rows"):
   `NOTIFICATION#{ulid}/META` listed newest-first through a GSI3
   `NOTIFICATIONS` partition, with a sparse GSI1 `NOTIFICATIONS#UNREAD` key
   that marking read removes; and a per-UTC-day dedupe claim
   `NOTIFYKEY#{yyyy-mm-dd}/KEY#{dedupe_key}` written in the same
   `TransactWriteItems` with `attribute_not_exists`, TTL'd after 3 days. The
   same `dedupe_key` makes at most one notification and one e-mail per day.
   For `error`, the creating transaction also writes `email_pending` (and the
   creator's send lease); only a confirmed SNS publish clears it. A send that
   failed, or that the time budget cut off, leaves the e-mail owed, and the
   next occurrence that day takes the lease (a conditional update, one sender
   at a time) and re-sends without writing a second row. `info` rows expire
   after 30 days through the table's existing `ttl` attribute; `error` and
   `warning` rows stay. No new index, no new store (R-N2).
3. **Writers.**
   - (a) **Failed runs.** `appendExecution` notifies for every `throw` /
     `failed_artefact_redaction` row, keyed
     `run-failed:{project}:{agent}:{skill}`, so no current or future EXEC
     writer can skip it. A caller opts out with `notify_on_failure: false`
     only when the operator is told another way, one root cause, one e-mail:
     `tools-api` (the operator watches the result synchronously); the
     orchestrator's per-task rows of a failed CCR batch POST, which send ONE
     batch-level notification (`dispatch-failed:{routine_id}`); and the
     orchestrator's per-binding prep-error rows (#650), which send ONE
     notification per tick for every binding it could not prepare
     (`prep-failed`, so at most one a day).
   - (b) **Podcast stall.** `wf-podcast` `/podcast/publish` computes the
     stall verdict (`wf-podcast/stall.ts`, now the only copy of the rule; it
     moved from `scripts/lib/podcast-stall.mjs`), returns it as `stall`, and
     notifies `error` on `stalled`, `info` on `awaiting-approval`.
     `podcast-publish/publish.mjs` only reads the returned verdict. Stalled
     needs a time signal as well as the snapshot (an aged uncovered article,
     nothing in flight, nothing published this run): no episode published in
     the last `PODCAST_STALL_DAYS` days, read as `days_since_last_publish`
     from the newest pubDate of the feed the route has just rebuilt. Without
     it, the run after every healthy publish read "stalled" (seen in
     production on 2026-12-05). An unknown last publish counts as not recent,
     so the check fails loud rather than going quiet. The notification is the
     route's last step, after the response is built.
   - (c) **Podcast articles passed over** (added 2026-12-07, #942, ML-041
     (c)). The same route returns `steppedPast`
     (`wf-podcast/stepped-past.ts`, stateless): uncovered analysis articles
     older than the newest article in flight, which the oldest-first picker
     handed out past. A non-empty list notifies `warning` (console only, no
     e-mail; the queue still moves), source `podcast-sources`, dedupe_key
     `podcast-stepped-past`, so at most one a day. It runs alongside (b),
     within the same 3 s budget.
4. **Read API** on the agents HTTP API, served by its own function
   `wf-notifications-api` (wf-agents-api is at Lambda's 20 480-byte
   resource-policy cap — ADR-0048): `GET /notifications`,
   `POST /notifications/{id}/read`, `POST /notifications/read-all`, all
   AWS_IAM (a notification body carries raw error text). Single operator
   (C-3): read state is on the row.

## Alternatives considered

- **SNS only (no rows).** E-mail without a record the console can show or
  mark read; and nothing to de-duplicate against except a second store.
- **CloudWatch metric filter + alarm on the error logs.** Already exists for
  Lambda `Errors`; a CCR run that writes `status: throw` through a 201
  response is not a Lambda error, so the class that failed for 18 days is
  exactly the one it cannot see. Alarms also cannot name the agent and skill.
- **DynamoDB Streams → a notifier Lambda.** One choke point without touching
  `appendExecution`, but a new event-source mechanism and a new function on
  every table write, for what is one conditional write at the place the
  failure is already known.
- **Notify at each call site** (engagements route, orchestrator). Leaves the
  next EXEC writer to remember; the shared writer exists to make that
  impossible.
- **A `STREAK#`-based trigger** (notify on the Nth consecutive failure). The
  streak projection is only maintained by the engagements route and is a
  rebuildable cache; the first failure of the day is what the operator
  asked to hear about.

## Consequences

- Cost (W-3): per notification, one 2-item transaction (~4 WCU) and at most
  one SNS e-mail publish; per console read, one GSI3 page query plus a COUNT
  over unread rows only. A few notifications a day — well under USD 0.01 a
  month. Two CloudWatch alarms (`WfNotifyFailuresAlarm`,
  `WfNotificationsApiErrorsAlarm`, USD 0.20/month); custom metric data
  points only on failures.
- The notifier-failure alarm e-mails through the same topic, so a broken
  topic cannot report itself; the logs and the metric still record it.
- Known gaps, not covered here: a CCR run that dies without writing back
  leaves only a `dispatched` breadcrumb (the daily `wf-audit` orphan-dispatch
  alarm covers it); a run that reports `skipped` while effectively failing is
  invisible by construction; a cadence that is not firing at all records
  nothing (the podcast stall verdict covers that one queue only).
- `notify` is awaited inside `appendExecution`: a failed-run write gains one
  transaction and one SNS call of latency, capped at 3 s. A call that hits
  the cap is reported failed and may still land; if it lands, the dedupe
  claim keeps it single.

## Related

- #931, #933, #932; ML-041 in `docs/memory-lint-backlog.md`.
- [ADR-0048](adr-0048-rooms-purpose-first-deliberation.md) — the
  own-function-per-route-family precedent.
- [ADR-0005](adr-0005-single-execution-model-ccr.md) — the CCR write-back
  that records most run outcomes.
