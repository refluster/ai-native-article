// Operator notifications — the one shared writer, plus the read helpers the
// console routes (notifications-api) are built on.
//
// Why: a daily cadence (podcast-script) failed 18 days in a row and nobody was
// told (ML-041, #932). A failure must reach the operator, not only a ledger.
//
// Rows (workforce/docs/data-model.md "Notification rows"):
//   NOTIFICATION#{ulid} / META          one notification. GSI3 `NOTIFICATIONS`
//                                       lists them newest first; a sparse GSI1
//                                       `NOTIFICATIONS#UNREAD` key marks unread
//                                       ones and is removed when read.
//   NOTIFYKEY#{yyyy-mm-dd} / KEY#{dedupe_key}
//                                       the per-UTC-day de-duplication claim,
//                                       written in the same transaction with
//                                       attribute_not_exists, so one dedupe_key
//                                       makes at most one notification (and one
//                                       e-mail) per day. TTL'd after 3 days.
//                                       For `error`, the creating transaction
//                                       writes `email_pending=true` (plus an
//                                       `email_attempt_at` lease) and only a
//                                       CONFIRMED SNS publish clears it. A send
//                                       that failed, or was cut off by the time
//                                       budget, leaves it set, and the next
//                                       occurrence that day re-sends (no second
//                                       row).
//
// Severity `error` is also published to the alarm topic (WfAlarmTopic,
// ALARM_TOPIC_ARN — the operator's e-mail subscription). The e-mail carries
// title, severity, source, agent and the console link only — never the body,
// which can hold raw error text; that stays in the console row. `info` rows
// expire after 30 days (the table's `ttl` attribute); error/warning rows stay.
//
// `notify` NEVER throws and is time-bounded (NOTIFY_TIME_BUDGET_MS; the SNS
// client makes one attempt): a failure to notify is logged loudly
// (`wf_notify_failed` / `wf_notify_email_failed`) and counted in the
// code-emitted `WfNotifyFailures` metric (Workforce/Notify), which
// WfNotifyFailuresAlarm in template.yaml watches; the caller's main work
// carries on.
// Single operator (C-3): no per-user state.

import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

import { putCountMetric } from "./cw-metric.js";
import { ddb } from "./ddb.js";
import { newUlid } from "./task.js";

export const NOTIFICATION_SEVERITIES = ["error", "warning", "info"] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

export const NOTIFICATIONS_LIST_PARTITION = "NOTIFICATIONS"; // gsi3pk
export const NOTIFICATIONS_UNREAD_PARTITION = "NOTIFICATIONS#UNREAD"; // gsi1pk (sparse)

export const NOTIFICATION_TITLE_MAX_CHARS = 200;
export const NOTIFICATION_BODY_MAX_CHARS = 2000;
export const NOTIFICATION_DEDUPE_KEY_MAX_CHARS = 200;
/** The dedupe claim outlives its UTC day by two days, then DynamoDB TTL GCs it. */
const DEDUPE_TTL_SECONDS = 3 * 86_400;
/** `info` notifications are housekeeping: DynamoDB TTL removes them after 30 days. */
export const INFO_TTL_SECONDS = 30 * 86_400;
/** Upper bound on one notify() call, so a hot path (POST /agents/{slug}/engagements,
 *  10 s Lambda timeout) can never time out because of it. */
export const NOTIFY_TIME_BUDGET_MS = 3000;
/** How long one sender holds the e-mail lease (`email_attempt_at`). Far above
 *  the SNS client's 2 s request timeout, so two senders never overlap; a
 *  sender cut off mid-send is replaced by the next occurrence after this. */
export const EMAIL_LEASE_MS = 60_000;
/** Upper bound on the failure metric the timeout path awaits before resolving. */
const TIMEOUT_METRIC_BUDGET_MS = 500;

const CONSOLE_BASE = (process.env.WF_CONSOLE_BASE_URL ?? "https://workforce.kohuehara.xyz").replace(/\/+$/, "");

export interface NotifyInput {
  severity: NotificationSeverity;
  /** What raised it, kebab-case: `run-failed`, `podcast-stall`, … */
  source: string;
  title: string;
  body: string;
  /** Same key → at most one notification per UTC day. */
  dedupe_key: string;
  agent_slug?: string | null;
  /** Console-relative path (`/agents/rhys`) or an absolute URL. */
  link?: string | null;
}

export interface NotificationRow {
  pk: `NOTIFICATION#${string}`;
  sk: "META";
  notification_id: string;
  created_at: string;
  severity: NotificationSeverity;
  source: string;
  title: string;
  body: string;
  agent_slug: string | null;
  link: string | null;
  dedupe_key: string;
  /** UTC day the dedupe claim covers (yyyy-mm-dd). */
  day: string;
  read_at?: string;
  /** Epoch seconds; `info` rows only (30 days). */
  ttl?: number;
  gsi3pk: typeof NOTIFICATIONS_LIST_PARTITION;
  gsi3sk: string;
  /** Present only while unread. */
  gsi1pk?: typeof NOTIFICATIONS_UNREAD_PARTITION;
  gsi1sk?: string;
}

export interface NotificationDedupeRow {
  pk: `NOTIFYKEY#${string}`;
  sk: `KEY#${string}`;
  notification_id: string;
  created_at: string;
  ttl: number;
  /** `error` only: set at creation, cleared after a confirmed SNS publish.
   *  Still set = the e-mail has not gone; the next occurrence that day re-sends. */
  email_pending?: boolean;
  /** When the current sender took the e-mail (ISO); a lease, see EMAIL_LEASE_MS. */
  email_attempt_at?: string;
}

/** The console contract (GET /notifications item). */
export interface NotificationView {
  id: string;
  created_at: string;
  severity: NotificationSeverity;
  source: string;
  title: string;
  body: string;
  agent_slug: string | null;
  link: string | null;
  read_at: string | null;
}

export type NotifyResult =
  | { status: "created"; id: string; emailed: boolean }
  | { status: "deduped"; emailed: boolean }
  | { status: "failed"; error: string };

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export function isNotificationId(id: string): boolean {
  return ULID_RE.test(id);
}

export function notificationPk(id: string): `NOTIFICATION#${string}` {
  return `NOTIFICATION#${id}`;
}

export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function cap(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Validate + build the two rows one notification writes. Pure; throws on a
 *  malformed input (a programming error at the call site). */
export function buildNotification(
  input: NotifyInput,
  id: string,
  now: Date,
): { row: NotificationRow; claim: NotificationDedupeRow } {
  if (!(NOTIFICATION_SEVERITIES as readonly string[]).includes(input.severity)) {
    throw new Error(`notify: invalid severity ${JSON.stringify(input.severity)}`);
  }
  for (const k of ["source", "title", "dedupe_key"] as const) {
    if (typeof input[k] !== "string" || input[k].trim().length === 0) {
      throw new Error(`notify: ${k} is required`);
    }
  }
  if (input.dedupe_key.length > NOTIFICATION_DEDUPE_KEY_MAX_CHARS) {
    throw new Error(`notify: dedupe_key longer than ${NOTIFICATION_DEDUPE_KEY_MAX_CHARS} chars`);
  }
  const createdAt = now.toISOString();
  const day = utcDay(now);
  const row: NotificationRow = {
    pk: notificationPk(id),
    sk: "META",
    notification_id: id,
    created_at: createdAt,
    severity: input.severity,
    source: input.source,
    title: cap(input.title.trim(), NOTIFICATION_TITLE_MAX_CHARS),
    body: cap(typeof input.body === "string" ? input.body.trim() : "", NOTIFICATION_BODY_MAX_CHARS),
    agent_slug: input.agent_slug ?? null,
    link: input.link ?? null,
    dedupe_key: input.dedupe_key,
    day,
    gsi3pk: NOTIFICATIONS_LIST_PARTITION,
    gsi3sk: createdAt,
    gsi1pk: NOTIFICATIONS_UNREAD_PARTITION,
    gsi1sk: createdAt,
  };
  if (input.severity === "info") row.ttl = Math.floor(now.getTime() / 1000) + INFO_TTL_SECONDS;
  const claim: NotificationDedupeRow = {
    pk: `NOTIFYKEY#${day}`,
    sk: `KEY#${input.dedupe_key}`,
    notification_id: id,
    created_at: createdAt,
    ttl: Math.floor(now.getTime() / 1000) + DEDUPE_TTL_SECONDS,
  };
  if (input.severity === "error") {
    // Written in the creating transaction: the e-mail is owed until a publish
    // is confirmed, and the creator holds the lease to send it.
    claim.email_pending = true;
    claim.email_attempt_at = createdAt;
  }
  return { row, claim };
}

export function toNotificationView(row: NotificationRow): NotificationView {
  return {
    id: row.notification_id,
    created_at: row.created_at,
    severity: row.severity,
    source: row.source,
    title: row.title,
    body: row.body,
    agent_slug: row.agent_slug ?? null,
    link: row.link ?? null,
    read_at: row.read_at ?? null,
  };
}

/** The e-mail for an `error` notification: title, severity, source, agent and
 *  the console link — never `body`, which can carry raw error text (it stays
 *  in the console row). SNS Subject must be printable ASCII under 100 chars
 *  with no line breaks, so non-ASCII is dropped there. */
export function snsMessage(row: NotificationRow): { Subject: string; Message: string } {
  const ascii = row.title.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim();
  const subject = `[workforce] ${ascii || row.source}`.slice(0, 99);
  const link = row.link ? (row.link.startsWith("/") ? `${CONSOLE_BASE}${row.link}` : row.link) : null;
  const lines = [
    row.title,
    "",
    `severity: ${row.severity}`,
    `source: ${row.source}`,
    ...(row.agent_slug ? [`agent: ${row.agent_slug}`] : []),
    ...(link ? [`link: ${link}`] : []),
    `at: ${row.created_at}`,
    "",
    "",
    `Details are in the console: ${CONSOLE_BASE}`,
    `One e-mail per "${row.dedupe_key}" per UTC day; later repeats today are suppressed.`,
  ];
  return { Subject: subject, Message: lines.join("\n") };
}

let _sns: SNSClient | undefined;
function sns(): SNSClient {
  // One attempt, short timeouts: notify() sits on hot paths. A failed send is
  // retried by the next occurrence of the same key (email_pending), not here.
  return (_sns ??= new SNSClient({ maxAttempts: 1, requestHandler: { connectionTimeout: 1000, requestTimeout: 2000 } }));
}

function tableName(): string {
  const t = process.env.TABLE_NAME;
  if (!t) throw new Error("TABLE_NAME env var is required");
  return t;
}

/** Every notifier failure: one loud log line, plus one `WfNotifyFailures`
 *  count (Workforce/Notify, Stage) — the metric WfNotifyFailuresAlarm in
 *  template.yaml watches, so a broken notifier is itself noticed. Best-effort:
 *  never throws (putCountMetric swallows its own errors). */
export const NOTIFY_METRIC_NAMESPACE = "Workforce/Notify";
async function loud(event: string, input: Partial<NotifyInput>, err: unknown): Promise<void> {
  console.error(JSON.stringify({
    event,
    source: input.source,
    dedupe_key: input.dedupe_key,
    severity: input.severity,
    title: input.title,
    error: err instanceof Error ? err.message : String(err),
  }));
  await putCountMetric(NOTIFY_METRIC_NAMESPACE, "WfNotifyFailures", 1);
}

function isDedupeConflict(err: unknown): boolean {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e?.name === "TransactionCanceledException" && e.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed";
}

/** Publish the e-mail for `row`; false (logged loudly) when it did not go. */
async function sendEmail(row: NotificationRow, input: NotifyInput): Promise<boolean> {
  const topic = process.env.ALARM_TOPIC_ARN;
  if (!topic) {
    await loud("wf_notify_email_failed", input, new Error("ALARM_TOPIC_ARN is not set"));
    return false;
  }
  try {
    await sns().send(new PublishCommand({ TopicArn: topic, ...snsMessage(row) }));
    return true;
  } catch (err) {
    await loud("wf_notify_email_failed", input, err);
    return false;
  }
}

/** The e-mail state transitions on the dedupe claim. Each returns true when
 *  the update applied; a store error is logged loudly and reads as false.
 *    take:    a later occurrence takes the lease for a pending e-mail
 *             (none held, or the holder's lease is older than EMAIL_LEASE_MS);
 *    sent:    a confirmed publish clears the flag and the lease;
 *    release: a failed publish drops the lease, keeping the flag, so the
 *             next occurrence can retry at once. */
async function emailState(
  claim: NotificationDedupeRow,
  op: "take" | "sent" | "release",
  now: Date,
  input: NotifyInput,
): Promise<boolean> {
  const update =
    op === "take"
      ? {
          UpdateExpression: "SET email_attempt_at = :now",
          ConditionExpression: "email_pending = :t AND (attribute_not_exists(email_attempt_at) OR email_attempt_at < :stale)",
          ExpressionAttributeValues: {
            ":t": true,
            ":now": now.toISOString(),
            ":stale": new Date(now.getTime() - EMAIL_LEASE_MS).toISOString(),
          },
        }
      : op === "sent"
        ? { UpdateExpression: "REMOVE email_pending, email_attempt_at", ConditionExpression: "attribute_exists(pk)" }
        : { UpdateExpression: "REMOVE email_attempt_at", ConditionExpression: "attribute_exists(pk)" };
  try {
    await ddb.send(new UpdateCommand({ TableName: tableName(), Key: { pk: claim.pk, sk: claim.sk }, ...update }));
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") return false;
    await loud("wf_notify_failed", input, err);
    return false;
  }
}

/** Send the owed e-mail, then record the outcome on the claim. */
async function sendAndRecord(row: NotificationRow, claim: NotificationDedupeRow, now: Date, input: NotifyInput): Promise<boolean> {
  const emailed = await sendEmail(row, input);
  await emailState(claim, emailed ? "sent" : "release", now, input);
  return emailed;
}

async function notifyOnce(input: NotifyInput, now: Date): Promise<NotifyResult> {
  let built: ReturnType<typeof buildNotification>;
  try {
    built = buildNotification(input, newUlid(), now);
  } catch (err) {
    await loud("wf_notify_failed", input, err);
    return { status: "failed", error: String(err) };
  }
  const { row, claim } = built;
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        // Index 0 on purpose: isDedupeConflict reads CancellationReasons[0].
        { Put: { TableName: tableName(), Item: claim, ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: tableName(), Item: row, ConditionExpression: "attribute_not_exists(pk)" } },
      ],
    }));
  } catch (err) {
    if (!isDedupeConflict(err)) {
      await loud("wf_notify_failed", input, err);
      return { status: "failed", error: err instanceof Error ? err.message : String(err) };
    }
    // Already notified today. If that e-mail is still owed (failed, or cut off
    // by the time budget), this occurrence takes the lease (a conditional
    // update, so one sender at a time) and re-sends — no second row. The flag
    // is cleared only after the publish is confirmed.
    let emailed = false;
    if (row.severity === "error" && (await emailState(claim, "take", now, input))) {
      emailed = await sendAndRecord(row, claim, now, input);
    }
    console.log(JSON.stringify({ event: "wf_notify_deduped", source: input.source, dedupe_key: input.dedupe_key, day: row.day, emailed }));
    return { status: "deduped", emailed };
  }
  let emailed = false;
  // The creator already holds the lease (written in the transaction).
  if (row.severity === "error") emailed = await sendAndRecord(row, claim, now, input);
  console.log(JSON.stringify({ event: "wf_notify_created", id: row.notification_id, source: row.source, severity: row.severity, emailed }));
  return { status: "created", id: row.notification_id, emailed };
}

/**
 * Record a notification (and e-mail it when `severity` is `error`). Never
 * throws, and returns within `budgetMs` plus at most 500 ms for the failure
 * metric (a call still in flight then is reported `failed`, logged and
 * counted; it may still land, and an e-mail it did not confirm stays owed). `deduped` = the same
 * dedupe_key already notified today.
 */
export async function notify(
  input: NotifyInput,
  now: Date = new Date(),
  budgetMs: number = NOTIFY_TIME_BUDGET_MS,
): Promise<NotifyResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<NotifyResult>((resolve) => {
    timer = setTimeout(() => {
      // Await the failure metric too, but bounded: a hung CloudWatch call must
      // not stretch the caller's budget by more than TIMEOUT_METRIC_BUDGET_MS.
      void Promise.race([
        loud("wf_notify_failed", input, new Error(`notify exceeded its ${budgetMs} ms budget`)),
        new Promise<void>((r) => setTimeout(r, TIMEOUT_METRIC_BUDGET_MS)),
      ]).then(() => resolve({ status: "failed", error: "timeout" }));
    }, budgetMs);
  });
  try {
    return await Promise.race([
      notifyOnce(input, now).catch(async (err: unknown): Promise<NotifyResult> => {
        await loud("wf_notify_failed", input, err);
        return { status: "failed", error: String(err) };
      }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ── Writer inputs (pure) ─────────────────────────────────────────────────────

/** EXEC statuses that mean "the run failed". `skipped` is a quiet day, not a failure. */
export function isFailedRunStatus(status: string): boolean {
  return status === "throw" || status === "failed_artefact_redaction";
}

/** A notice a run asks to raise on the operator's Notifications page, sent on
 *  its engagement write (`POST /agents/{slug}/engagements` → `notice`). For a
 *  run that succeeded or skipped but left the operator something to act on —
 *  e.g. the L1→L2 picker retiring an unfetchable source with `L2 Skip`.
 *  Never `error`: a failure is a `throw` engagement, which already notifies. */
export const ENGAGEMENT_NOTICE_SEVERITIES = ["warning", "info"] as const;
export type EngagementNoticeSeverity = (typeof ENGAGEMENT_NOTICE_SEVERITIES)[number];

export interface EngagementNotice {
  severity: EngagementNoticeSeverity;
  title: string;
  body: string;
  /** Client key, scoped server-side to agent × skill. Omitted → one notice
   *  per agent × skill × title per UTC day. */
  dedupe_key?: string;
}

/** Parse the wire `notice`. Returns the notice, or an error string for a 400.
 *  Closed shape: an unknown severity or an empty title is rejected, never
 *  dropped (W-4); over-long text is cut to the notification limits. */
export function parseEngagementNotice(raw: unknown): { notice: EngagementNotice } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: "notice must be an object" };
  const n = raw as Record<string, unknown>;
  if (typeof n.severity !== "string" || !(ENGAGEMENT_NOTICE_SEVERITIES as readonly string[]).includes(n.severity)) {
    return { error: `notice.severity must be one of ${ENGAGEMENT_NOTICE_SEVERITIES.join("|")}` };
  }
  if (typeof n.title !== "string" || n.title.trim() === "") return { error: "notice.title must be a non-empty string" };
  if (typeof n.body !== "string") return { error: "notice.body must be a string" };
  if (n.dedupe_key !== undefined && n.dedupe_key !== null && typeof n.dedupe_key !== "string") {
    return { error: "notice.dedupe_key must be a string" };
  }
  return {
    notice: {
      severity: n.severity as EngagementNoticeSeverity,
      title: n.title.trim().slice(0, NOTIFICATION_TITLE_MAX_CHARS),
      body: n.body.slice(0, NOTIFICATION_BODY_MAX_CHARS),
      ...(typeof n.dedupe_key === "string" && n.dedupe_key.trim() ? { dedupe_key: n.dedupe_key.trim() } : {}),
    },
  };
}

/** The notification for an engagement's `notice`. */
export function engagementNoticeNotification(run: {
  agent_slug: string;
  skill_name: string;
  notice: EngagementNotice;
}): NotifyInput {
  const key = run.notice.dedupe_key ?? run.notice.title;
  return {
    severity: run.notice.severity,
    source: "run-notice",
    title: run.notice.title,
    body: run.notice.body,
    dedupe_key: `run-notice:${run.agent_slug}:${run.skill_name}:${key}`.slice(0, NOTIFICATION_DEDUPE_KEY_MAX_CHARS),
    agent_slug: run.agent_slug,
    link: `/agents/${run.agent_slug}`,
  };
}

/** The notification for a failed run (one per project × agent × skill per UTC day). */
export function runFailureNotification(run: {
  agent_slug: string;
  skill_name: string;
  project_id: string;
  status: string;
  error?: string;
  reason_code?: string;
  repeat_count?: number;
}): NotifyInput {
  const parts = [`Project ${run.project_id}, status ${run.status}.`];
  if (run.reason_code) parts.push(`Reason: ${run.reason_code}.`);
  if (run.repeat_count && run.repeat_count > 1) parts.push(`${run.repeat_count} consecutive failures for this reason.`);
  parts.push(run.error && run.error.trim() ? `Error: ${run.error.trim()}` : "No error text was recorded.");
  return {
    severity: "error",
    source: "run-failed",
    title: `${run.agent_slug} · ${run.skill_name} failed`,
    body: parts.join(" "),
    dedupe_key: `run-failed:${run.project_id}:${run.agent_slug}:${run.skill_name}`,
    agent_slug: run.agent_slug,
    link: `/agents/${run.agent_slug}`,
  };
}

/** The ONE notification for a CCR batch whose dispatch POST failed: one root
 *  cause, however many tasks it held (keyed per routine per UTC day). */
export function dispatchBatchFailureNotification(batch: {
  routineId: string;
  reason: string;
  items: Array<{ slug: string; skill: string }>;
}): NotifyInput {
  const tasks = batch.items.map((i) => `${i.slug} · ${i.skill}`);
  const shown = tasks.slice(0, 20).join(", ") + (tasks.length > 20 ? `, … (+${tasks.length - 20})` : "");
  return {
    severity: "error",
    source: "dispatch-failed",
    title: `CCR dispatch failed: ${tasks.length} task(s) not started`,
    body: `Routine ${batch.routineId}. Tasks: ${shown}. Error: ${batch.reason.trim() || "(none recorded)"}`,
    dedupe_key: `dispatch-failed:${batch.routineId}`.slice(0, NOTIFICATION_DEDUPE_KEY_MAX_CHARS),
    agent_slug: null,
    link: null,
  };
}

/** ONE notification for every binding the orchestrator tick could not prepare
 *  (missing project_id, unknown skill, credential read error). The per-binding
 *  EXEC rows opt out of their own notification. Keyed `prep-failed`: the
 *  dedupe claim is already per UTC day, so this is at most one per day. */
export function prepFailureNotification(items: Array<{ slug: string; skill: string; reason: string }>): NotifyInput {
  const shown = items.slice(0, 20).map((i) => `${i.slug} · ${i.skill}: ${i.reason.trim().slice(0, 160) || "(none recorded)"}`);
  return {
    severity: "error",
    source: "prep-failed",
    title: `Orchestrator could not prepare ${items.length} binding(s)`,
    body: shown.join("\n") + (items.length > 20 ? `\n… (+${items.length - 20})` : ""),
    dedupe_key: "prep-failed",
    agent_slug: null,
    link: null,
  };
}

// ── Read side (notifications-api) ────────────────────────────────────────────

export const NOTIFICATIONS_PAGE_DEFAULT = 50;
export const NOTIFICATIONS_PAGE_MAX = 100;

function decodeCursor(cursor: string): Record<string, unknown> {
  const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid cursor");
  return v as Record<string, unknown>;
}

/** Newest-first page of notifications. A key-only query with Limit and no
 *  FilterExpression, so a page is exactly `limit` rows (no Limit-vs-Filter
 *  shrinkage). Throws `invalid cursor` on a cursor this API did not issue. */
export async function listNotifications(opts: { limit: number; cursor?: string }): Promise<{
  items: NotificationRow[];
  next_cursor: string | null;
}> {
  const res = await ddb.send(new QueryCommand({
    TableName: tableName(),
    IndexName: "GSI3",
    KeyConditionExpression: "gsi3pk = :p",
    ExpressionAttributeValues: { ":p": NOTIFICATIONS_LIST_PARTITION },
    ScanIndexForward: false,
    Limit: opts.limit,
    ExclusiveStartKey: opts.cursor ? decodeCursor(opts.cursor) : undefined,
  }));
  return {
    items: (res.Items ?? []) as NotificationRow[],
    next_cursor: res.LastEvaluatedKey ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString("base64url") : null,
  };
}

/** Unread count: a COUNT query over the sparse unread partition, drained
 *  page by page (a COUNT query still stops at 1 MB per page). */
export async function countUnread(): Promise<number> {
  let total = 0;
  let start: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new QueryCommand({
      TableName: tableName(),
      IndexName: "GSI1",
      KeyConditionExpression: "gsi1pk = :p",
      ExpressionAttributeValues: { ":p": NOTIFICATIONS_UNREAD_PARTITION },
      Select: "COUNT",
      ExclusiveStartKey: start,
    }));
    total += res.Count ?? 0;
    start = res.LastEvaluatedKey;
  } while (start);
  return total;
}

/** Mark one notification read. Idempotent: a second call returns the first
 *  `read_at`. Returns null when no such notification exists. */
export async function markNotificationRead(id: string, now: Date = new Date()): Promise<string | null> {
  try {
    const res = await ddb.send(new UpdateCommand({
      TableName: tableName(),
      Key: { pk: notificationPk(id), sk: "META" },
      UpdateExpression: "SET read_at = if_not_exists(read_at, :now) REMOVE gsi1pk, gsi1sk",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeValues: { ":now": now.toISOString() },
      ReturnValues: "ALL_NEW",
    }));
    return (res.Attributes?.read_at as string | undefined) ?? null;
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") return null;
    throw err;
  }
}

/** Mark every unread notification read; returns how many this call marked.
 *  Walks the sparse unread partition to the end (drained), then updates each
 *  row conditionally so a row another call already marked is not counted. */
export async function markAllNotificationsRead(now: Date = new Date()): Promise<number> {
  const ids: string[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new QueryCommand({
      TableName: tableName(),
      IndexName: "GSI1",
      KeyConditionExpression: "gsi1pk = :p",
      ExpressionAttributeValues: { ":p": NOTIFICATIONS_UNREAD_PARTITION },
      ProjectionExpression: "notification_id",
      ExclusiveStartKey: start,
    }));
    for (const item of res.Items ?? []) {
      if (typeof item.notification_id === "string") ids.push(item.notification_id);
    }
    start = res.LastEvaluatedKey;
  } while (start);

  const at = now.toISOString();
  let marked = 0;
  const BATCH = 10;
  for (let i = 0; i < ids.length; i += BATCH) {
    const results = await Promise.all(ids.slice(i, i + BATCH).map(async (id): Promise<number> => {
      try {
        await ddb.send(new UpdateCommand({
          TableName: tableName(),
          Key: { pk: notificationPk(id), sk: "META" },
          UpdateExpression: "SET read_at = :now REMOVE gsi1pk, gsi1sk",
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(read_at)",
          ExpressionAttributeValues: { ":now": at },
        }));
        return 1;
      } catch (err) {
        if ((err as { name?: string })?.name === "ConditionalCheckFailedException") return 0;
        throw err;
      }
    }));
    marked += results.reduce((a, b) => a + b, 0);
  }
  return marked;
}
