// shared/notify.ts — the operator-notification writer and its read helpers.
//
// Pins: one notification (and one e-mail) per dedupe_key per UTC day; only
// `error` is e-mailed; notify never throws; the list is newest first with a
// working cursor; the unread count and read-all drain every page; mark-read
// is idempotent; a failed run builds the agent × skill notification.

import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const rows = new Map<string, Row>();
const k = (pk: string, sk: string) => `${pk}|${sk}`;
/** Fake DynamoDB page size for GSI1 queries, to prove the drains loop. */
const GSI1_PAGE = 2;
let failNextTransact: Error | undefined;
/** When set, every ddb.send waits this long first (the time-budget test). */
let ddbDelayMs = 0;
/** UpdateExpressions applied to dedupe claims' e-mail state, in order. */
const emailUpdates: string[] = [];

function cancelled(codes: string[]): Error {
  return Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}
function condFailed(): Error {
  return Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });
}

vi.mock("./ddb.js", () => ({
  ddb: {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: any }) => {
      if (ddbDelayMs) await new Promise((r) => setTimeout(r, ddbDelayMs));
      const kind = cmd.constructor.name;
      const input = cmd.input;
      if (kind === "TransactWriteCommand") {
        if (failNextTransact) { const e = failNextTransact; failNextTransact = undefined; throw e; }
        const puts = input.TransactItems.map((t: any) => t.Put.Item as Row);
        const codes = puts.map((it: Row) => (rows.has(k(it.pk, it.sk)) ? "ConditionalCheckFailed" : "None"));
        if (codes.some((c: string) => c !== "None")) throw cancelled(codes);
        for (const it of puts) rows.set(k(it.pk, it.sk), { ...it });
        return {};
      }
      if (kind === "QueryCommand") {
        const p = input.ExpressionAttributeValues[":p"];
        const [pkA, skA] = input.IndexName === "GSI3" ? ["gsi3pk", "gsi3sk"] : ["gsi1pk", "gsi1sk"];
        let list = [...rows.values()].filter((r) => r[pkA] === p);
        list.sort((a, b) => (a[skA] < b[skA] ? -1 : a[skA] > b[skA] ? 1 : a.pk < b.pk ? -1 : 1));
        if (input.ScanIndexForward === false) list.reverse();
        if (input.ExclusiveStartKey) {
          const i = list.findIndex((r) => r.pk === input.ExclusiveStartKey.pk);
          list = list.slice(i + 1);
        }
        const size = input.Limit ?? (input.IndexName === "GSI1" ? GSI1_PAGE : 1000);
        const page = list.slice(0, size);
        const more = list.length > size;
        const last = page[page.length - 1];
        const lek = more && last ? { pk: last.pk, sk: last.sk, [pkA]: last[pkA], [skA]: last[skA] } : undefined;
        if (input.Select === "COUNT") return { Count: page.length, LastEvaluatedKey: lek };
        return { Items: page.map((r) => ({ ...r })), LastEvaluatedKey: lek };
      }
      if (kind === "UpdateCommand" && input.UpdateExpression.includes("email_attempt_at")) {
        emailUpdates.push(input.UpdateExpression);
        const claim = rows.get(k(input.Key.pk, input.Key.sk));
        if (!claim) throw condFailed();
        if (input.UpdateExpression.startsWith("SET")) {
          // take: email_pending = true AND (no lease OR lease older than :stale)
          const v = input.ExpressionAttributeValues;
          const free = claim.email_attempt_at === undefined || claim.email_attempt_at < v[":stale"];
          if (claim.email_pending !== true || !free) throw condFailed();
          claim.email_attempt_at = v[":now"];
        } else {
          delete claim.email_attempt_at;
          if (input.UpdateExpression.includes("email_pending")) delete claim.email_pending;
        }
        return {};
      }
      if (kind === "UpdateCommand") {
        const row = rows.get(k(input.Key.pk, input.Key.sk));
        if (!row) throw condFailed();
        if (input.ConditionExpression.includes("attribute_not_exists(read_at)") && row.read_at) throw condFailed();
        row.read_at = input.UpdateExpression.includes("if_not_exists") ? (row.read_at ?? input.ExpressionAttributeValues[":now"]) : input.ExpressionAttributeValues[":now"];
        delete row.gsi1pk;
        delete row.gsi1sk;
        return { Attributes: { ...row } };
      }
      throw new Error(`unexpected command ${kind}`);
    }),
  },
}));

const metrics: Array<[string, string, number]> = [];
vi.mock("./cw-metric.js", () => ({
  putCountMetric: vi.fn(async (ns: string, name: string, v: number) => { metrics.push([ns, name, v]); }),
}));

const published: Array<{ TopicArn: string; Subject: string; Message: string }> = [];
let failPublish = false;
let hangPublish = false;
vi.mock("@aws-sdk/client-sns", () => ({
  SNSClient: class {
    async send(cmd: { input: any }) {
      if (hangPublish) return new Promise(() => {}); // a send cut off (Lambda frozen)
      if (failPublish) throw new Error("sns down");
      published.push(cmd.input);
      return {};
    }
  },
  PublishCommand: class {
    constructor(public input: unknown) {}
  },
}));

process.env.TABLE_NAME = "wf-table-test";
const n = await import("./notify.js");

const base = (over: Partial<Parameters<typeof n.notify>[0]> = {}) => ({
  severity: "error" as const,
  source: "run-failed",
  title: "rhys · podcast-script failed",
  body: "Error: HEAD https://techcrunch.com/x → 403",
  dedupe_key: "run-failed:agent-workforce:rhys:podcast-script",
  agent_slug: "rhys",
  link: "/agents/rhys",
  ...over,
});

beforeEach(() => {
  rows.clear();
  published.length = 0;
  metrics.length = 0;
  failPublish = false;
  hangPublish = false;
  failNextTransact = undefined;
  ddbDelayMs = 0;
  emailUpdates.length = 0;
  process.env.ALARM_TOPIC_ARN = "arn:aws:sns:us-west-2:1:wf-alarm-topic-test";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("notify", () => {
  it("writes one notification and one e-mail per dedupe_key per UTC day", async () => {
    const day1 = new Date("2026-12-05T01:00:00Z");
    const first = await n.notify(base(), day1);
    expect(first).toMatchObject({ status: "created", emailed: true });
    expect(await n.notify(base(), new Date("2026-12-05T23:59:00Z"))).toEqual({ status: "deduped", emailed: false });
    expect(published).toHaveLength(1);
    expect(published[0]!.TopicArn).toBe(process.env.ALARM_TOPIC_ARN);
    expect(published[0]!.Message).toContain("https://workforce.kohuehara.xyz/agents/rhys");
    // The body (raw error text) never leaves the console row.
    expect(published[0]!.Message).not.toContain("techcrunch");
    expect(published[0]!.Message).toContain("rhys · podcast-script failed");

    // A new UTC day notifies again.
    expect(await n.notify(base(), new Date("2026-12-06T00:00:01Z"))).toMatchObject({ status: "created" });
    expect(published).toHaveLength(2);
    // A different key on the same day is its own notification.
    expect(await n.notify(base({ dedupe_key: "run-failed:rhys:other" }), day1)).toMatchObject({ status: "created" });
  });

  const claimOf = (day: string) => rows.get(k(`NOTIFYKEY#${day}`, `KEY#${base().dedupe_key}`))!;

  it("writes email_pending in the creating transaction and clears it only after a confirmed publish", async () => {
    const { claim } = n.buildNotification(base(), "01JEX4MP7E0000000000000000", new Date("2026-12-05T01:00:00Z"));
    expect(claim).toMatchObject({ email_pending: true, email_attempt_at: "2026-12-05T01:00:00.000Z" });
    // info / warning owe no e-mail.
    expect(n.buildNotification(base({ severity: "info" }), "01JEX4MP7E0000000000000000", new Date()).claim.email_pending).toBeUndefined();

    expect(await n.notify(base(), new Date("2026-12-05T01:00:00Z"))).toMatchObject({ status: "created", emailed: true });
    expect(claimOf("2026-12-05").email_pending).toBeUndefined();
    expect(claimOf("2026-12-05").email_attempt_at).toBeUndefined();
    // No separate "set pending" write: only the clear after the publish.
    expect(emailUpdates).toEqual(["REMOVE email_pending, email_attempt_at"]);
  });

  it("re-sends a failed e-mail on the next occurrence that day, without a second row", async () => {
    const day = new Date("2026-12-05T01:00:00Z");
    failPublish = true;
    expect(await n.notify(base(), day)).toMatchObject({ status: "created", emailed: false });
    expect(claimOf("2026-12-05").email_pending).toBe(true);
    expect(claimOf("2026-12-05").email_attempt_at).toBeUndefined(); // lease released

    // Still failing: stays pending.
    expect(await n.notify(base(), day)).toEqual({ status: "deduped", emailed: false });
    expect(claimOf("2026-12-05").email_pending).toBe(true);

    failPublish = false;
    expect(await n.notify(base(), day)).toEqual({ status: "deduped", emailed: true });
    expect(published).toHaveLength(1);
    expect(claimOf("2026-12-05").email_pending).toBeUndefined();
    // Sent once: later occurrences are plain dedupes.
    expect(await n.notify(base(), day)).toEqual({ status: "deduped", emailed: false });
    expect(published).toHaveLength(1);
    expect([...rows.values()].filter((r) => r.sk === "META")).toHaveLength(1);
  });

  it("keeps the e-mail owed when the time budget cuts the publish off, and a later occurrence sends it", async () => {
    const t0 = new Date("2026-12-05T01:00:00Z");
    hangPublish = true;
    expect(await n.notify(base(), t0, 50)).toEqual({ status: "failed", error: "timeout" });
    // The row and the flag landed in the transaction; nothing cleared it.
    expect([...rows.values()].filter((r) => r.sk === "META")).toHaveLength(1);
    expect(claimOf("2026-12-05")).toMatchObject({ email_pending: true, email_attempt_at: t0.toISOString() });

    hangPublish = false;
    // Inside the cut-off sender's lease: no second sender.
    expect(await n.notify(base(), new Date(t0.getTime() + 10_000))).toEqual({ status: "deduped", emailed: false });
    expect(published).toHaveLength(0);
    // Once the lease is stale, the next occurrence takes it and sends.
    expect(await n.notify(base(), new Date(t0.getTime() + n.EMAIL_LEASE_MS + 1000))).toEqual({ status: "deduped", emailed: true });
    expect(published).toHaveLength(1);
    expect(claimOf("2026-12-05").email_pending).toBeUndefined();
  });

  it("returns within its time budget when the store hangs, with the failure metric already emitted", async () => {
    ddbDelayMs = 200;
    const t0 = Date.now();
    const r = await n.notify(base(), new Date(), 50);
    expect(r).toEqual({ status: "failed", error: "timeout" });
    expect(Date.now() - t0).toBeLessThan(180);
    expect(metrics).toEqual([["Workforce/Notify", "WfNotifyFailures", 1]]);
  });

  it("records warning and info without an e-mail", async () => {
    expect(await n.notify(base({ severity: "info", dedupe_key: "a" }))).toMatchObject({ status: "created", emailed: false });
    expect(await n.notify(base({ severity: "warning", dedupe_key: "b" }))).toMatchObject({ status: "created", emailed: false });
    expect(published).toHaveLength(0);
  });

  it("keeps the row and logs loudly when the e-mail fails", async () => {
    failPublish = true;
    const r = await n.notify(base());
    expect(r).toMatchObject({ status: "created", emailed: false });
    expect([...rows.values()].some((x) => x.sk === "META")).toBe(true);
    expect(String((console.error as any).mock.calls[0][0])).toContain("wf_notify_email_failed");
    expect(metrics).toEqual([["Workforce/Notify", "WfNotifyFailures", 1]]);
  });

  it("never throws: a store failure or a bad input comes back as failed", async () => {
    failNextTransact = new Error("throttled");
    expect(await n.notify(base())).toMatchObject({ status: "failed" });
    expect(await n.notify(base({ title: " " }))).toMatchObject({ status: "failed" });
    expect(await n.notify(base({ severity: "fatal" as any }))).toMatchObject({ status: "failed" });
    expect(published).toHaveLength(0);
    expect(String((console.error as any).mock.calls[0][0])).toContain("wf_notify_failed");
    // Each failure ticks the metric the WfNotifyFailures alarm watches.
    expect(metrics).toEqual([
      ["Workforce/Notify", "WfNotifyFailures", 1],
      ["Workforce/Notify", "WfNotifyFailures", 1],
      ["Workforce/Notify", "WfNotifyFailures", 1],
    ]);
  });
});

describe("buildNotification / snsMessage", () => {
  it("keys the rows per R-N7 and caps title and body", () => {
    const now = new Date("2026-12-05T09:00:00Z");
    const { row, claim } = n.buildNotification(
      base({ title: "t".repeat(500), body: "b".repeat(5000) }), "01JEX4MP7E0000000000000000", now,
    );
    expect(row.pk).toBe("NOTIFICATION#01JEX4MP7E0000000000000000");
    expect(row.sk).toBe("META");
    expect(row.title.length).toBe(n.NOTIFICATION_TITLE_MAX_CHARS);
    expect(row.body.length).toBe(n.NOTIFICATION_BODY_MAX_CHARS);
    expect(row).toMatchObject({ gsi3pk: "NOTIFICATIONS", gsi3sk: now.toISOString(), gsi1pk: "NOTIFICATIONS#UNREAD", day: "2026-12-05" });
    expect(claim).toMatchObject({ pk: "NOTIFYKEY#2026-12-05", sk: "KEY#run-failed:agent-workforce:rhys:podcast-script" });
    expect(claim.ttl).toBe(Math.floor(now.getTime() / 1000) + 3 * 86400);
    expect(row.ttl).toBeUndefined();
  });

  it("gives info rows a 30-day TTL and keeps error / warning rows", () => {
    const now = new Date("2026-12-05T09:00:00Z");
    const id = "01JEX4MP7E0000000000000000";
    expect(n.buildNotification(base({ severity: "info" }), id, now).row.ttl).toBe(Math.floor(now.getTime() / 1000) + 30 * 86400);
    expect(n.buildNotification(base({ severity: "warning" }), id, now).row.ttl).toBeUndefined();
    expect(n.buildNotification(base({ severity: "error" }), id, now).row.ttl).toBeUndefined();
  });

  it("keeps the SNS subject printable ASCII under 100 chars", () => {
    const { row } = n.buildNotification(base({ title: "ポッドキャスト stalled\n" + "x".repeat(200) }), "01JEX4MP7E0000000000000000", new Date());
    const { Subject } = n.snsMessage(row);
    expect(Subject.length).toBeLessThan(100);
    expect(Subject).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe("runFailureNotification", () => {
  it("names the agent, skill and error, keyed per agent × skill", () => {
    const input = n.runFailureNotification({
      agent_slug: "rhys", skill_name: "podcast-script", project_id: "agent-workforce",
      status: "throw", error: "citation guard: HEAD 403", reason_code: "guard_refused", repeat_count: 18,
    });
    expect(input).toMatchObject({
      severity: "error", source: "run-failed", agent_slug: "rhys", link: "/agents/rhys",
      dedupe_key: "run-failed:agent-workforce:rhys:podcast-script", title: "rhys · podcast-script failed",
    });
    expect(input.body).toContain("citation guard: HEAD 403");
    expect(input.body).toContain("18 consecutive failures");
  });

  it("builds one batch-level notification for a failed CCR dispatch", () => {
    const input = n.dispatchBatchFailureNotification({
      routineId: "trig_abc", reason: "POST timed out",
      items: [{ slug: "alice", skill: "feed-post" }, { slug: "bob", skill: "pr-autopilot" }],
    });
    expect(input).toMatchObject({ severity: "error", source: "dispatch-failed", dedupe_key: "dispatch-failed:trig_abc", agent_slug: null });
    expect(input.title).toContain("2 task(s)");
    expect(input.body).toContain("alice · feed-post, bob · pr-autopilot");
    expect(input.body).toContain("POST timed out");
  });

  it("builds one tick-level notification for bindings the orchestrator could not prepare", () => {
    const items = Array.from({ length: 22 }, (_, i) => ({ slug: `a${i}`, skill: "feed-post", reason: "binding missing project_id" }));
    const input = n.prepFailureNotification(items);
    expect(input).toMatchObject({ severity: "error", source: "prep-failed", dedupe_key: "prep-failed", agent_slug: null });
    expect(input.title).toBe("Orchestrator could not prepare 22 binding(s)");
    expect(input.body).toContain("a0 · feed-post: binding missing project_id");
    expect(input.body).toContain("… (+2)");
  });

  it("counts throw and failed_artefact_redaction as failures, not skipped", () => {
    expect(n.isFailedRunStatus("throw")).toBe(true);
    expect(n.isFailedRunStatus("failed_artefact_redaction")).toBe(true);
    expect(n.isFailedRunStatus("skipped")).toBe(false);
    expect(n.isFailedRunStatus("ok")).toBe(false);
    expect(n.isFailedRunStatus("dispatched")).toBe(false);
  });
});

describe("engagement notice", () => {
  it("parses a closed-shape notice and cuts over-long text to the limits", () => {
    const r = n.parseEngagementNotice({ severity: "warning", title: `  ${"t".repeat(300)} `, body: "b".repeat(3000), dedupe_key: " k " });
    expect("notice" in r).toBe(true);
    const notice = (r as { notice: { severity: string; title: string; body: string; dedupe_key?: string } }).notice;
    expect(notice.severity).toBe("warning");
    expect(notice.title).toHaveLength(n.NOTIFICATION_TITLE_MAX_CHARS);
    expect(notice.body).toHaveLength(n.NOTIFICATION_BODY_MAX_CHARS);
    expect(notice.dedupe_key).toBe("k");
  });

  it.each([
    ["not an object", "x"],
    ["an array", []],
    ["error severity", { severity: "error", title: "t", body: "b" }],
    ["unknown severity", { severity: "loud", title: "t", body: "b" }],
    ["empty title", { severity: "info", title: "  ", body: "b" }],
    ["missing body", { severity: "info", title: "t" }],
    ["non-string dedupe_key", { severity: "info", title: "t", body: "b", dedupe_key: 3 }],
  ])("rejects %s", (_label, raw) => {
    expect("error" in n.parseEngagementNotice(raw)).toBe(true);
  });

  it("keys the notification per agent × skill × client key (title when none)", () => {
    const withKey = n.engagementNoticeNotification({
      agent_slug: "ingrid", skill_name: "article-level2",
      notice: { severity: "warning", title: "2 L1 sources skipped", body: "b", dedupe_key: "abc" },
    });
    expect(withKey).toMatchObject({
      severity: "warning", source: "run-notice", agent_slug: "ingrid", link: "/agents/ingrid",
      dedupe_key: "run-notice:ingrid:article-level2:abc", title: "2 L1 sources skipped",
    });
    const noKey = n.engagementNoticeNotification({
      agent_slug: "ingrid", skill_name: "article-level2", notice: { severity: "info", title: "T", body: "b" },
    });
    expect(noKey.dedupe_key).toBe("run-notice:ingrid:article-level2:T");
  });
});

describe("read side", () => {
  async function seed(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await n.notify(base({ severity: "info", dedupe_key: `k${i}` }), new Date(Date.UTC(2026, 11, 5, 0, i)));
    }
  }

  it("lists newest first and pages with the cursor", async () => {
    await seed(5);
    const p1 = await n.listNotifications({ limit: 3 });
    expect(p1.items.map((r) => r.dedupe_key)).toEqual(["k4", "k3", "k2"]);
    expect(p1.next_cursor).toEqual(expect.any(String));
    const p2 = await n.listNotifications({ limit: 3, cursor: p1.next_cursor! });
    expect(p2.items.map((r) => r.dedupe_key)).toEqual(["k1", "k0"]);
    expect(p2.next_cursor).toBeNull();
    expect(n.toNotificationView(p2.items[0]!)).toEqual({
      id: p2.items[0]!.notification_id, created_at: p2.items[0]!.created_at, severity: "info",
      source: "run-failed", title: base().title, body: base().body, agent_slug: "rhys", link: "/agents/rhys", read_at: null,
    });
  });

  it("rejects a cursor it did not issue", async () => {
    await expect(n.listNotifications({ limit: 3, cursor: "not-a-cursor" })).rejects.toThrow();
  });

  it("counts unread across every page and marks one read idempotently", async () => {
    await seed(5);
    expect(await n.countUnread()).toBe(5);
    const id = (await n.listNotifications({ limit: 1 })).items[0]!.notification_id;
    const at = await n.markNotificationRead(id, new Date("2026-12-05T10:00:00Z"));
    expect(at).toBe("2026-12-05T10:00:00.000Z");
    expect(await n.markNotificationRead(id, new Date("2026-12-05T11:00:00Z"))).toBe(at);
    expect(await n.countUnread()).toBe(4);
    expect(await n.markNotificationRead("01JNOSUCHNOTIFICATION00000")).toBeNull();
  });

  it("marks all unread across every page and reports how many it marked", async () => {
    await seed(5);
    const id = (await n.listNotifications({ limit: 1 })).items[0]!.notification_id;
    await n.markNotificationRead(id);
    expect(await n.markAllNotificationsRead()).toBe(4);
    expect(await n.countUnread()).toBe(0);
    expect(await n.markAllNotificationsRead()).toBe(0);
  });

  it("recognises notification ids", () => {
    expect(n.isNotificationId("01JEX4MP7E0000000000000000")).toBe(true);
    expect(n.isNotificationId("../etc")).toBe(false);
  });
});
