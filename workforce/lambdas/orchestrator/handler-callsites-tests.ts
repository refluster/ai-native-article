// FU-031 class A (PR #870, cycle-2 findings owen A1/A2, mateo A1): the two
// call sites of writeDispatchThrowRow — the batch-error loop in handler() and
// the catch in handleDispatch — driven through the exported handler() with the
// shared modules mocked. handler-tests.ts pins the helper; this file pins that
// the helper is actually called, once per task, with the right project.

process.env.STAGE = "test";
process.env.TABLE_NAME = "wf-table-test";

import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  scanPrefix: vi.fn(),
  queryBySkPrefix: vi.fn(),
  getItem: vi.fn(),
  claimDispatchSlot: vi.fn(),
  releaseDispatchSlot: vi.fn(),
  fireCcrRoutine: vi.fn(),
  appendExecution: vi.fn(),
  getCredential: vi.fn(),
  recordEstimatedSpend: vi.fn(),
}));

vi.mock("../shared/ddb.js", async (orig) => ({
  ...(await orig<typeof import("../shared/ddb.js")>()),
  scanPrefix: m.scanPrefix,
  queryBySkPrefix: m.queryBySkPrefix,
  getItem: m.getItem,
}));
vi.mock("../shared/dispatch.js", async (orig) => ({
  ...(await orig<typeof import("../shared/dispatch.js")>()),
  claimDispatchSlot: m.claimDispatchSlot,
  releaseDispatchSlot: m.releaseDispatchSlot,
}));
vi.mock("../shared/ccr-fire.js", async (orig) => ({
  ...(await orig<typeof import("../shared/ccr-fire.js")>()),
  fireCcrRoutine: m.fireCcrRoutine,
}));
vi.mock("../shared/project.js", async (orig) => ({
  ...(await orig<typeof import("../shared/project.js")>()),
  appendExecution: m.appendExecution,
  getCredential: m.getCredential,
}));
vi.mock("../shared/engagement-token.js", () => ({ mintEngagementToken: async () => ({ token: "t" }) }));
vi.mock("../shared/budget.js", () => ({
  getMonthSpend: async () => ({ total_usd: 0 }),
  recordCapReached: async () => false,
  wouldBreachBudget: () => false,
  recordEstimatedSpend: m.recordEstimatedSpend,
}));
vi.mock("../shared/cron-match.js", () => ({ matchesNow: () => true }));
const notifySpy = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ status: "created", id: "x", emailed: true })));
vi.mock("../shared/notify.js", async (orig) => ({
  ...(await orig<typeof import("../shared/notify.js")>()),
  notify: notifySpy,
}));

const { handler } = await import("./handler.js");

const binding = (project: string) => ({
  skill: "feed-post",
  executor: "claude-code-routine",
  trigger: { scheduler: "external", invoked_by: "api", cron: "cron(0 * * * ? *)" },
  routine_spec: "workforce/docs/routines/agent-runner.md",
  project_id: project,
});
const agent = (slug: string, project: string) => ({
  slug,
  archived: false,
  paused: false,
  budget_monthly_usd_default: 100,
  bindings: [binding(project)],
});

const rows = () => m.appendExecution.mock.calls.map((c) => c[0] as Record<string, any>);

beforeEach(() => {
  vi.clearAllMocks();
  notifySpy.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  m.queryBySkPrefix.mockResolvedValue([]);
  m.getCredential.mockResolvedValue({ token: "x" });
  m.appendExecution.mockResolvedValue(undefined);
  m.recordEstimatedSpend.mockResolvedValue(undefined);
  m.releaseDispatchSlot.mockResolvedValue(undefined);
  m.claimDispatchSlot.mockImplementation(async () => ({ claimed: true, claimed_at: "2026-11-03T00:00:00.000Z" }));
});

describe("handler() prep-error path", () => {
  // #932 review: N bindings the tick cannot prepare → N EXEC rows that opt out
  // of their own notification, and ONE notification for the tick.
  it("writes a throw row per failed binding and raises one prep-failed notification", async () => {
    m.scanPrefix.mockResolvedValueOnce({
      items: [agent("alice", "proj-a"), agent("bob", "proj-b")],
      cursor: undefined,
    });
    m.getCredential.mockRejectedValue(new Error("credential read failed"));

    const result = await handler({}, {} as never);

    const r = rows();
    expect(r).toHaveLength(2);
    for (const x of r) {
      expect(x.status).toBe("throw");
      expect(x.notify_on_failure).toBe(false);
    }
    expect(result.skipped.map((s) => s.reason)).toEqual([
      expect.stringMatching(/^ccr_prep_error: /),
      expect.stringMatching(/^ccr_prep_error: /),
    ]);
    expect(m.fireCcrRoutine).not.toHaveBeenCalled();
    expect(notifySpy).toHaveBeenCalledTimes(1);
    const input = notifySpy.mock.calls[0]![0] as { source: string; dedupe_key: string; title: string; body: string };
    expect(input).toMatchObject({ severity: "error", source: "prep-failed", dedupe_key: "prep-failed" });
    expect(input.title).toContain("2 binding(s)");
    expect(input.body).toContain("alice · feed-post");
    expect(input.body).toContain("bob · feed-post");
  });
});

describe("handler() batch-error loop", () => {
  // Catches: the loop being deleted, or writing one row per batch instead of
  // one per task; and each row taking another task's project (held/items drift).
  it("writes one throw row per task with that task's own project and releases every slot", async () => {
    m.scanPrefix.mockResolvedValueOnce({
      items: [agent("alice", "proj-a"), agent("bob", "proj-b")],
      cursor: undefined,
    });
    m.fireCcrRoutine.mockRejectedValueOnce(new Error("POST timed out"));

    const result = await handler({}, {} as never);

    const r = rows();
    expect(r).toHaveLength(2);
    expect(r.map((x) => [x.agent_slug, x.project_id, x.status])).toEqual([
      ["alice", "proj-a", "throw"],
      ["bob", "proj-b", "throw"],
    ]);
    for (const x of r) expect(x.error).toMatch(/^ccr_batch_error\[/);
    expect(m.releaseDispatchSlot).toHaveBeenCalledTimes(2);
    expect(result.dispatched).toEqual([]);
    expect(result.skipped).toHaveLength(2);
    // One root cause → one notification for the batch, none per task row.
    for (const x of r) expect(x.notify_on_failure).toBe(false);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0]![0]).toMatchObject({ severity: "error", source: "dispatch-failed" });
    expect((notifySpy.mock.calls[0]![0] as { body: string }).body).toContain("alice · feed-post, bob · feed-post");
  });

  // Catches: a ledger failure aborting the tick before slots are released or
  // before the remaining tasks are recorded.
  it("still returns, with every slot released, when appendExecution rejects", async () => {
    m.scanPrefix.mockResolvedValueOnce({
      items: [agent("alice", "proj-a"), agent("bob", "proj-b")],
      cursor: undefined,
    });
    m.fireCcrRoutine.mockRejectedValueOnce(new Error("POST timed out"));
    m.appendExecution.mockRejectedValue(new Error("ddb down"));

    const result = await handler({}, {} as never);

    expect(m.appendExecution).toHaveBeenCalledTimes(2);
    expect(m.releaseDispatchSlot).toHaveBeenCalledTimes(2);
    expect(result.skipped).toHaveLength(2);
  });

  // Catches: dispatched[] leaking the new per-item `project` field into the
  // tick result on the success path; and that FU-031 class B breadcrumb is
  // written exactly once per successfully fired item.
  it("keeps dispatched[] entries to slug/binding_idx/skill on success, writes one dispatched breadcrumb", async () => {
    m.scanPrefix.mockResolvedValueOnce({ items: [agent("alice", "proj-a")], cursor: undefined });
    m.fireCcrRoutine.mockResolvedValueOnce({ session_id: "s", session_url: "u" });

    const result = await handler({}, {} as never);

    expect(result.dispatched).toEqual([{ slug: "alice", binding_idx: 0, skill: "feed-post" }]);
    // FU-031 class B: one dispatched breadcrumb row per fired item.
    expect(m.appendExecution).toHaveBeenCalledTimes(1);
    expect(m.appendExecution.mock.calls[0]![0]).toMatchObject({
      project_id: "proj-a",
      agent_slug: "alice",
      skill_name: "feed-post",
      status: "dispatched",
      used_credential_types: [],
    });
  });

  // FU-031 class B (review A5): the cost-ledger charge for a fired batch must
  // not be gated on the breadcrumb writes.
  it("charges the cost ledger before writing breadcrumbs, even if a breadcrumb write never settles", async () => {
    m.scanPrefix.mockResolvedValueOnce({ items: [agent("alice", "proj-a")], cursor: undefined });
    m.fireCcrRoutine.mockResolvedValueOnce({ session_id: "s", session_url: "u" });
    m.appendExecution.mockImplementation(() => new Promise(() => {})); // hangs forever

    void handler({}, {} as never); // intentionally not awaited: the write hangs
    await vi.waitFor(() => expect(m.appendExecution).toHaveBeenCalledTimes(1));

    expect(m.recordEstimatedSpend).toHaveBeenCalledTimes(1);
    expect(m.recordEstimatedSpend.mock.invocationCallOrder[0]!).toBeLessThan(
      m.appendExecution.mock.invocationCallOrder[0]!,
    );
  });
});

describe("handleDispatch catch (adr-0025 on-demand path)", () => {
  const event = { dispatch: { agent_slug: "alice", binding_idx: 0, reason: "t", requested_by: "t" } };

  // Catches: the ledger write being dropped, or the original error being
  // replaced instead of rethrown.
  it("writes one throw row then rethrows the original error", async () => {
    m.getItem.mockResolvedValueOnce(agent("alice", "proj-a"));
    m.fireCcrRoutine.mockRejectedValueOnce(new Error("fire failed"));

    await expect(handler(event, {} as never)).rejects.toThrow("fire failed");

    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ agent_slug: "alice", project_id: "proj-a", status: "throw", error: "fire failed" });
  });

  // Catches: a ledger failure masking the dispatch error the caller must see.
  it("rethrows the original error even when appendExecution also rejects", async () => {
    m.getItem.mockResolvedValueOnce(agent("alice", "proj-a"));
    m.fireCcrRoutine.mockRejectedValueOnce(new Error("fire failed"));
    m.appendExecution.mockRejectedValue(new Error("ddb down"));

    await expect(handler(event, {} as never)).rejects.toThrow("fire failed");
    expect(m.appendExecution).toHaveBeenCalledTimes(1);
  });
});
