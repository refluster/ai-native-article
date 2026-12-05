// wf-notifications-api — the console contract for GET /notifications,
// POST /notifications/{id}/read and POST /notifications/read-all (#932).
// The DynamoDB side is covered by shared/notify-tests.ts; this pins the
// HTTP envelope: IAM re-check, limit/cursor validation, response shapes.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";

const list = vi.fn();
const unread = vi.fn();
const markOne = vi.fn();
const markAll = vi.fn();

vi.mock("../shared/notify.js", async () => {
  const real = await vi.importActual<typeof import("../shared/notify.js")>("../shared/notify.js");
  return {
    ...real,
    listNotifications: (...a: unknown[]) => list(...a),
    countUnread: () => unread(),
    markNotificationRead: (...a: unknown[]) => markOne(...a),
    markAllNotificationsRead: () => markAll(),
  };
});
vi.mock("../shared/ddb.js", () => ({ ddb: { send: vi.fn() } }));
const metric = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../shared/cw-metric.js", () => ({ putCountMetric: (...a: unknown[]) => metric(...a) }));

const { handler, parseLimit } = await import("./handler.js");

const ID = "01JEX4MP7E0000000000000000";
function ev(routeKey: string, opts: { qs?: Record<string, string>; id?: string; iam?: boolean } = {}): APIGatewayProxyEventV2 {
  return {
    routeKey,
    queryStringParameters: opts.qs,
    pathParameters: opts.id ? { id: opts.id } : undefined,
    requestContext: opts.iam === false ? {} : { authorizer: { iam: { userArn: "arn:aws:sts::1:assumed-role/op/x" } } },
  } as unknown as APIGatewayProxyEventV2;
}
async function call(e: APIGatewayProxyEventV2): Promise<{ status: number; body: any }> {
  const r = (await handler(e)) as Exclude<APIGatewayProxyResultV2, string>;
  return { status: r.statusCode!, body: JSON.parse(r.body as string) };
}

beforeEach(() => {
  list.mockReset();
  unread.mockReset();
  markOne.mockReset();
  markAll.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /notifications", () => {
  it("returns the contract shape, newest first, with the unread count", async () => {
    list.mockResolvedValue({
      items: [{
        pk: `NOTIFICATION#${ID}`, sk: "META", notification_id: ID, created_at: "2026-12-05T01:00:00.000Z",
        severity: "error", source: "run-failed", title: "rhys · podcast-script failed", body: "Error: 403",
        agent_slug: "rhys", link: "/agents/rhys", dedupe_key: "run-failed:rhys:podcast-script", day: "2026-12-05",
        gsi3pk: "NOTIFICATIONS", gsi3sk: "2026-12-05T01:00:00.000Z", gsi1pk: "NOTIFICATIONS#UNREAD", gsi1sk: "x",
      }],
      next_cursor: "abc",
    });
    unread.mockResolvedValue(7);
    const r = await call(ev("GET /notifications"));
    expect(r.status).toBe(200);
    expect(list).toHaveBeenCalledWith({ limit: 50, cursor: undefined });
    expect(r.body).toEqual({
      notifications: [{
        id: ID, created_at: "2026-12-05T01:00:00.000Z", severity: "error", source: "run-failed",
        title: "rhys · podcast-script failed", body: "Error: 403", agent_slug: "rhys", link: "/agents/rhys", read_at: null,
      }],
      unread: 7,
      next_cursor: "abc",
    });
  });

  it("passes limit and cursor through and validates limit", async () => {
    list.mockResolvedValue({ items: [], next_cursor: null });
    unread.mockResolvedValue(0);
    expect((await call(ev("GET /notifications", { qs: { limit: "100", cursor: "c1" } }))).status).toBe(200);
    expect(list).toHaveBeenCalledWith({ limit: 100, cursor: "c1" });
    for (const bad of ["0", "101", "-1", "abc", "1.5"]) {
      expect((await call(ev("GET /notifications", { qs: { limit: bad } }))).body.error).toBe("invalid_limit");
    }
  });

  it("answers 400 on a cursor it did not issue", async () => {
    list.mockRejectedValue(Object.assign(new Error("bad"), { name: "SyntaxError" }));
    const r = await call(ev("GET /notifications", { qs: { cursor: "junk" } }));
    expect(r).toEqual({ status: 400, body: { error: "invalid_cursor" } });
  });

  it("refuses a request without an IAM principal", async () => {
    expect((await call(ev("GET /notifications", { iam: false }))).status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });
});

describe("POST /notifications/{id}/read and /read-all", () => {
  it("marks one read and returns {id, read_at}", async () => {
    markOne.mockResolvedValue("2026-12-05T10:00:00.000Z");
    expect(await call(ev("POST /notifications/{id}/read", { id: ID }))).toEqual({
      status: 200, body: { id: ID, read_at: "2026-12-05T10:00:00.000Z" },
    });
  });

  it("answers 404 for an unknown or malformed id", async () => {
    markOne.mockResolvedValue(null);
    expect((await call(ev("POST /notifications/{id}/read", { id: ID }))).status).toBe(404);
    expect((await call(ev("POST /notifications/{id}/read", { id: "../x" }))).status).toBe(404);
    expect(markOne).toHaveBeenCalledTimes(1);
  });

  it("marks all and returns {marked}", async () => {
    markAll.mockResolvedValue(3);
    expect(await call(ev("POST /notifications/read-all"))).toEqual({ status: 200, body: { marked: 3 } });
  });

  it("answers 500 without leaking the error", async () => {
    markAll.mockRejectedValue(new Error("throttled"));
    expect(await call(ev("POST /notifications/read-all"))).toEqual({ status: 500, body: { error: "internal_error" } });
    // Counted for the alarm: the invocation itself does not error.
    expect(metric).toHaveBeenCalledWith("Workforce/Notify", "WfNotificationsApiErrors", 1);
  });
});

describe("parseLimit", () => {
  it("defaults to 50 and bounds 1..100", () => {
    expect(parseLimit(undefined)).toBe(50);
    expect(parseLimit("1")).toBe(1);
    expect(parseLimit("100")).toBe(100);
    expect(parseLimit("101")).toBeUndefined();
  });
});
