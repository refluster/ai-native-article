// Unit tests for wf-messaging-reply (Epic-013 Story 3).
//
// The shared messaging store, the Claude wrapper, the persona row read, and
// CloudWatch are all mocked — these tests pin the handler's decision logic:
// loop-safety skips, the per-thread budget, the W-1 guards (artefact / empty /
// truncation), the __NO_REPLY_NEEDED__ sentinel, the happy-path write, and
// the group round hand-off (adr-0047).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: class {
    send() {
      return Promise.resolve();
    }
  },
  PutMetricDataCommand: class {
    constructor(public input: unknown) {}
  },
}));

// Group rounds (adr-0047): the Lambda async-invokes itself for the next
// member. Capture the payloads.
const lambdaSend = vi.fn();
vi.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: class {
    send(cmd: unknown) {
      return lambdaSend(cmd);
    }
  },
  InvokeCommand: class {
    constructor(public input: { FunctionName: string; Payload: Uint8Array }) {}
  },
}));

const complete = vi.fn();
vi.mock("../shared/llm-anthropic.js", () => ({
  complete: (...args: unknown[]) => complete(...args),
}));

const getThreadDetail = vi.fn();
const sendMessage = vi.fn();
vi.mock("../shared/messaging.js", () => ({
  MESSAGING_OPERATOR_ID: "operator",
  getThreadDetail: (...args: unknown[]) => getThreadDetail(...args),
  sendMessage: (...args: unknown[]) => sendMessage(...args),
}));

// Recall + memory grounding (skill 0.2.0). Mocked wholesale: memory.ts
// throws at module load without BUCKET_NAME, and recall-prompt pulls the
// whole ddb/voyage stack. Defaults are "nothing to recall" — individual
// tests override.
const buildRecallBlock = vi.fn();
vi.mock("../shared/recall-prompt.js", () => ({
  buildRecallBlock: (...args: unknown[]) => buildRecallBlock(...args),
}));
const readIndex = vi.fn();
const readChunk = vi.fn();
const readChunksSince = vi.fn();
const listExecutions = vi.fn();
vi.mock("../shared/project.js", () => ({
  listExecutions: (...args: unknown[]) => listExecutions(...args),
}));
vi.mock("../shared/memory.js", () => ({
  readChunksSince: (...args: unknown[]) => readChunksSince(...args),
  readIndex: (...args: unknown[]) => readIndex(...args),
  readChunk: (...args: unknown[]) => readChunk(...args),
}));

// ADR-0007: the persona is DDB-only (AGENT#{slug}/META row). The bundled
// file fallback retired with step 6b — a missing row/prompt throws.
const getItem = vi.fn();
vi.mock("../shared/ddb.js", () => ({
  getItem: (...args: unknown[]) => getItem(...args),
}));

import { handler } from "./handler.js";

const MAYA_META = {
  pk: "AGENT#maya",
  sk: "META",
  slug: "maya",
  model: "anthropic:claude-sonnet-4-6",
  system_prompt: "You are Maya, a backend engineer on the workforce.",
};

const NOW = new Date().toISOString();
const TODAY = NOW.slice(0, 10);

function thread(
  messages: Array<{ from: string; body: string; at?: string; id?: string }>,
  participants = ["maya"],
) {
  return {
    thread_id: "01THREAD",
    participants,
    group: participants.length > 1,
    starred: false,
    created_by: "operator",
    created_at: NOW,
    messages: messages.map((m) => ({ message_id: m.id ?? "m", from: m.from, at: m.at ?? NOW, body: m.body })),
  };
}

function completion(text: string, stop_reason = "end_turn") {
  return { text, tokens_in: 120, tokens_out: 18, stop_reason, cost_usd: 0.001 };
}

beforeEach(() => {
  process.env.AWS_LAMBDA_FUNCTION_NAME = "wf-messaging-reply-test";
  lambdaSend.mockReset();
  lambdaSend.mockResolvedValue({});
  complete.mockReset();
  getThreadDetail.mockReset();
  sendMessage.mockReset();
  sendMessage.mockResolvedValue({ message_id: "01REPLY" });
  buildRecallBlock.mockReset();
  buildRecallBlock.mockResolvedValue("");
  readIndex.mockReset();
  readIndex.mockResolvedValue(undefined);
  readChunk.mockReset();
  readChunksSince.mockReset();
  readChunksSince.mockResolvedValue([]);
  listExecutions.mockReset();
  listExecutions.mockResolvedValue([]);
  getItem.mockReset();
  getItem.mockResolvedValue(MAYA_META);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("happy path", () => {
  it("generates a reply and writes the talent MSG row with LLM metadata", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([{ from: "operator", body: "Did the migration land?" }]),
    );
    complete.mockResolvedValueOnce(completion("Yes — merged an hour ago, backfill running now."));

    const res = await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(res).toEqual({ status: "ok", message_id: "01REPLY" });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![0]).toMatchObject({
      thread_id: "01THREAD",
      from: "maya",
      body: "Yes — merged an hour ago, backfill running now.",
      finish_reason: "end_turn",
      tokens_in: 120,
      tokens_out: 18,
      skill_version: "0.6.0",
    });
    // The persona system prompt is fed into the LLM system prompt.
    expect(complete.mock.calls[0]![0].system).toContain("You are Maya");
    expect(complete.mock.calls[0]![0].model).toBe("anthropic:claude-sonnet-4-6");
  });
});

describe("persona source (ADR-0007 — DDB only)", () => {
  it("reads model + system_prompt from the AGENT# META row", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "ping" }]));
    complete.mockResolvedValueOnce(completion("pong."));

    await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(getItem).toHaveBeenCalledWith("AGENT#maya", "META");
    expect(complete.mock.calls[0]![0].system).toContain("You are Maya");
  });

  it("throws (W-4) when the row lacks system_prompt — no file fallback exists", async () => {
    getItem.mockResolvedValueOnce({ ...MAYA_META, system_prompt: undefined });
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "ping" }]));

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /lacks model\/system_prompt/,
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("throws when the META row is missing entirely", async () => {
    getItem.mockResolvedValueOnce(undefined);
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "ping" }]));

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /AGENT#maya\/META row not found/,
    );
  });
});

describe("recall packet grounding (0.2.0)", () => {
  it("folds the recall block and the latest memory summary into the system prompt", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([{ from: "operator", body: "How did the backfill go?" }]),
    );
    buildRecallBlock.mockResolvedValueOnce(
      "## Relevant past work (recalled)\n\n- [2026-06-08 · feed-post · ok] Backfill finished clean.",
    );
    readIndex.mockResolvedValueOnce({ memver: 7, last_compacted_memver: 7, latest_summary_key: "memory/maya/v0007.md" });
    readChunk.mockResolvedValueOnce("Working on the EXEC backfill; ledger now consistent.");
    complete.mockResolvedValueOnce(completion("Finished yesterday — ledger is consistent now."));

    const res = await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(res.status).toBe("ok");
    const system = complete.mock.calls[0]![0].system as string;
    expect(system).toContain("Relevant past work (recalled)");
    expect(system).toContain("Backfill finished clean.");
    expect(system).toContain("## Your working notes (newest first)");
    expect(system).toContain("ledger now consistent");
    // Recall is keyed on the inbound message + the agent's self project.
    expect(buildRecallBlock.mock.calls[0]![0]).toMatchObject({
      caller_agent_slug: "maya",
      brief: "How did the backfill go?",
      skillName: "messaging-reply",
      projectId: "self/maya",
      recall_k: 10,
      charCap: 6000,
    });
    expect(readChunk).toHaveBeenCalledWith("memory/maya/v0007.md");
  });

  it("caps an oversized rolling summary with a visible omission marker", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "Status?" }]));
    readIndex.mockResolvedValueOnce({ memver: 9, last_compacted_memver: 9, latest_summary_key: "memory/maya/v0009.md" });
    readChunk.mockResolvedValueOnce("x".repeat(200_000));
    complete.mockResolvedValueOnce(completion("All good."));

    await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    const system = complete.mock.calls[0]![0].system as string;
    expect(system).toContain("…(older memory omitted)");
    expect(system).toContain("x".repeat(50_000));
    expect(system).not.toContain("x".repeat(80_001));
  });

  it("0.6.0: grounds on the curated memory, the newest ledger rows and rows near the question", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([{ from: "operator", body: "Did you attend the executive retreat?" }]),
    );
    getItem.mockResolvedValueOnce({
      ...MAYA_META,
      memory: { last_updated: "2026-12-21", body: "# MEMORY\n\n" + "pad ".repeat(2000) + "I chaired a room at the retreat." },
    });
    const feed = Array.from({ length: 40 }, (_, i) => ({
      sk: `F${i}`,
      skill_name: "feed-post",
      status: "ok",
      started_at: `2026-12-22T${String(23 - (i % 24)).padStart(2, "0")}:00:00.000Z`,
      summary: `feed post ${i}`,
    }));
    listExecutions.mockResolvedValueOnce([
      ...feed,
      { sk: "R1", skill_name: "exec-retreat", status: "ok", started_at: "2026-12-20T05:10:00.000Z", summary: "Represented policy in the 2026-12 retreat and board meeting." },
      { sk: "OLD", skill_name: "feed-post", status: "ok", started_at: "2026-06-01T00:00:00.000Z", summary: "Notes ahead of the spring retreat planning." },
    ]);
    readIndex.mockResolvedValueOnce({ memver: 12, last_compacted_memver: 10, latest_summary_key: "memory/maya/v0010.md" });
    readChunk.mockResolvedValueOnce("LONG-TERM SUMMARY");
    readChunksSince.mockResolvedValueOnce(["note eleven", "note twelve"]);
    complete.mockResolvedValueOnce(completion("Yes — I chaired one of the rooms."));

    await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    const system = complete.mock.calls[0]![0].system as string;
    // Curated memory is whole: the fact sits ~8,000 chars in.
    expect(system).toContain("## Your memory (curated)");
    expect(system).toContain("I chaired a room at the retreat.");
    // Newest first, capped per skill, so the single engagement row survives 40 feed rows.
    expect(system).toContain("## Your recent work (newest first)");
    expect(system).toContain("exec-retreat · ok] Represented policy in the 2026-12 retreat");
    expect(system.match(/· feed-post · ok\] feed post/g)!.length).toBe(5);
    // An old row outside the recent window is found by its words.
    expect(system).toContain("## Past work near this question");
    expect(system).toContain("spring retreat planning");
    // Rolling memory: newest run note first, summary last.
    expect(system.indexOf("note twelve")).toBeLessThan(system.indexOf("note eleven"));
    expect(system.indexOf("note eleven")).toBeLessThan(system.indexOf("LONG-TERM SUMMARY"));
    expect(readChunksSince).toHaveBeenCalledWith("maya", 10, 12);
    expect(listExecutions).toHaveBeenCalledWith({ agent_slug: "maya", limit: 400 });
  });

  it("fail-soft: a broken ledger read still produces a reply", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "ping" }]));
    listExecutions.mockRejectedValueOnce(new Error("ddb offline"));
    complete.mockResolvedValueOnce(completion("pong — all quiet."));

    const res = await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(res.status).toBe("ok");
  });

  it("fail-soft: a broken memory read still produces a reply", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "ping" }]));
    readIndex.mockRejectedValueOnce(new Error("ddb offline"));
    complete.mockResolvedValueOnce(completion("pong — all quiet."));

    const res = await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(res.status).toBe("ok");
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("__NO_REPLY_NEEDED__ sentinel", () => {
  it("writes no message and reports skipped", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "Nice. Ship it." }]));
    complete.mockResolvedValueOnce(completion("__NO_REPLY_NEEDED__"));

    const res = await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(res).toEqual({ status: "skipped", reason: "no_reply_needed" });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe("W-1 guards", () => {
  it("throws on an LLM-failure artefact in the head", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "Status?" }]));
    complete.mockResolvedValueOnce(completion("As an AI language model, I cannot..."));

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /llm_artefact_in_head/,
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("throws on an empty body after trim", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "Status?" }]));
    complete.mockResolvedValueOnce(completion("   \n  "));

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /empty reply body/,
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("propagates the truncation throw from complete()", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "Status?" }]));
    complete.mockRejectedValueOnce(new Error("anthropic stop_reason=max_tokens (truncated)."));

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /max_tokens/,
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe("loop safety + budget", () => {
  it("skips when the last message is already the agent's own (no inbound)", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([
        { from: "operator", body: "ping" },
        { from: "maya", body: "already replied" },
      ]),
    );

    const res = await handler({ thread_id: "01THREAD", addressed_slug: "maya" });

    expect(res).toEqual({ status: "skipped", reason: "no_inbound" });
    expect(complete).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("throws when the per-thread daily reply budget is exhausted", async () => {
    const burst = Array.from({ length: 50 }, () => ({ from: "maya", body: "x", at: NOW }));
    getThreadDetail.mockResolvedValueOnce(
      thread([...burst, { from: "operator", body: "one more?", at: NOW }]),
    );

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /reply budget exhausted/,
    );
    expect(complete).not.toHaveBeenCalled();
    expect(TODAY).toBe(NOW.slice(0, 10)); // guard: fixtures are same-UTC-day
  });
});

describe("input validation", () => {
  it("refuses to address the operator", async () => {
    await expect(handler({ thread_id: "01THREAD", addressed_slug: "operator" })).rejects.toThrow(
      /must be a talent/,
    );
  });

  it("throws when the addressed slug is not a participant", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ from: "operator", body: "hi" }], ["dario"]));

    await expect(handler({ thread_id: "01THREAD", addressed_slug: "maya" })).rejects.toThrow(
      /not a participant/,
    );
  });
});

/** Decode the round hand-off payload of the n-th self-invoke. */
function handoff(n = 0): Record<string, unknown> {
  const cmd = lambdaSend.mock.calls[n]![0] as { input: { FunctionName: string; Payload: Uint8Array } };
  expect(cmd.input.FunctionName).toBe("wf-messaging-reply-test");
  return JSON.parse(Buffer.from(cmd.input.Payload).toString("utf8"));
}

describe("group rounds (adr-0047)", () => {
  const GROUP = ["nadia", "dario", "maya"];
  const ROUND = { thread_id: "01THREAD", trigger_message_id: "01B" };

  it("replies, then hands the round to the next member with the rest of the list", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([{ id: "01B", from: "operator", body: "Everyone, where are we?" }], GROUP),
    );
    complete.mockResolvedValueOnce(completion("Nadia here — sprint entry is blocked on the board."));

    const res = await handler({ ...ROUND, addressed_slug: "nadia", then: ["dario", "maya"] });

    expect(res.status).toBe("ok");
    expect(handoff()).toEqual({ ...ROUND, addressed_slug: "dario", then: ["maya"] });
  });

  it("lets a later member read earlier replies and tells it to speak even in a group", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread(
        [
          { id: "01B", from: "operator", body: "Everyone, where are we?" },
          { id: "01C", from: "nadia", body: "Dario, any architecture concern left?" },
        ],
        GROUP,
      ),
    );
    complete.mockResolvedValueOnce(completion("One: the L0/L1 path match is prefix-based."));

    await handler({ ...ROUND, addressed_slug: "dario", then: ["maya"] });

    const call = complete.mock.calls[0]![0];
    expect(call.user).toContain("nadia: Dario, any architecture concern left?");
    expect(call.system).toContain("GROUP thread");
    expect(call.system).toContain("`nadia`, `maya`");
    // Recall keys on the operator's message, not the previous member's reply.
    expect(buildRecallBlock.mock.calls[0]![0].brief).toBe("Everyone, where are we?");
    expect(handoff()).toEqual({ ...ROUND, addressed_slug: "maya", then: [] });
  });

  it("the last member of the round hands off to no one", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([{ id: "01B", from: "operator", body: "Everyone?" }], GROUP),
    );
    complete.mockResolvedValueOnce(completion("Maya: on it."));

    await handler({ ...ROUND, addressed_slug: "maya", then: [] });

    expect(lambdaSend).not.toHaveBeenCalled();
  });

  it("still hands off when this member's reply fails, then rethrows", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread([{ id: "01B", from: "operator", body: "Everyone?" }], GROUP),
    );
    complete.mockResolvedValueOnce(completion("As an AI, I cannot"));

    await expect(handler({ ...ROUND, addressed_slug: "nadia", then: ["dario"] })).rejects.toThrow(
      /llm_artefact/,
    );
    expect(handoff()).toMatchObject({ addressed_slug: "dario" });
  });

  it("skips a member who already answered this round (retried invoke) but keeps the round going", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread(
        [
          { id: "01B", from: "operator", body: "Everyone?" },
          { id: "01C", from: "nadia", body: "Answered." },
          { id: "01D", from: "dario", body: "Me too." },
        ],
        GROUP,
      ),
    );

    const res = await handler({ ...ROUND, addressed_slug: "nadia", then: ["dario"] });

    expect(res).toEqual({ status: "skipped", reason: "already_replied" });
    expect(complete).not.toHaveBeenCalled();
    expect(handoff()).toMatchObject({ addressed_slug: "dario" });
  });

  it("stops the round when the operator has written again (a newer round covers everyone)", async () => {
    getThreadDetail.mockResolvedValueOnce(
      thread(
        [
          { id: "01B", from: "operator", body: "Everyone?" },
          { id: "01C", from: "nadia", body: "Answered." },
          { id: "01D", from: "operator", body: "Actually, new question." },
        ],
        GROUP,
      ),
    );

    const res = await handler({ ...ROUND, addressed_slug: "dario", then: ["maya"] });

    expect(res).toEqual({ status: "skipped", reason: "superseded" });
    expect(complete).not.toHaveBeenCalled();
    expect(lambdaSend).not.toHaveBeenCalled();
  });

  it("a 1:1 thread gets no group instructions", async () => {
    getThreadDetail.mockResolvedValueOnce(thread([{ id: "01B", from: "operator", body: "hi" }]));
    complete.mockResolvedValueOnce(completion("Hi — the migration is done."));

    await handler({ ...ROUND, addressed_slug: "maya" });

    expect(complete.mock.calls[0]![0].system).not.toContain("GROUP thread");
    expect(lambdaSend).not.toHaveBeenCalled();
  });
});
