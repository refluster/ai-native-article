// wf-notifications-api Lambda handler — the operator's notification inbox
// (#932), behind the SAME HTTP API as wf-agents-api (WfAgentsHttpApi).
//
// Routes (all AWS_IAM at API GW, re-checked here — a notification body
// carries raw error text, so even the read is operator-only):
//   GET  /notifications?limit=<1..100, default 50>&cursor=<opaque>
//        → { notifications: NotificationView[], unread, next_cursor }   newest first
//   POST /notifications/{id}/read   → { id, read_at }    idempotent; 404 unknown id
//   POST /notifications/read-all    → { marked }
//
// Rows and the writer live in shared/notify.ts. Single operator (C-3): read
// state is on the row itself, no per-user state.
//
// Why this is its own function: wf-agents-api is at Lambda's 20 480-byte
// resource-policy cap (one permission statement per HttpApi event; adr-0048,
// check-route-permission-budget.mjs). New route families go on their own
// function behind the shared API — the rooms-api / feed-likes-api shape.
// The three routeKey literals below are load-bearing: check-openapi-routes.mjs
// reads them.

import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";

import { putCountMetric } from "../shared/cw-metric.js";
import {
  NOTIFICATIONS_PAGE_DEFAULT,
  NOTIFICATIONS_PAGE_MAX,
  NOTIFY_METRIC_NAMESPACE,
  countUnread,
  isNotificationId,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  toNotificationView,
} from "../shared/notify.js";

function reply(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  };
}

/** True when API GW's AWS_IAM authorizer resolved a principal. The gateway
 *  already enforces it; this is defence in depth (same as rooms-api). */
function isIamAuthenticated(event: APIGatewayProxyEventV2): boolean {
  const ctx = event.requestContext as unknown as { authorizer?: { iam?: { userArn?: string } } };
  return Boolean(ctx.authorizer?.iam?.userArn);
}

/** `?limit=` → 1..100, default 50. Undefined = invalid (400). */
export function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return NOTIFICATIONS_PAGE_DEFAULT;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= NOTIFICATIONS_PAGE_MAX ? n : undefined;
}

async function list(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const limit = parseLimit(qs.limit);
  if (limit === undefined) {
    return reply(400, { error: "invalid_limit", detail: `limit must be an integer 1..${NOTIFICATIONS_PAGE_MAX}` });
  }
  let page: Awaited<ReturnType<typeof listNotifications>>;
  try {
    page = await listNotifications({ limit, cursor: qs.cursor || undefined });
  } catch (err) {
    // A cursor this API did not issue: undecodable, or rejected by DynamoDB.
    const e = err as { name?: string; message?: string };
    if (qs.cursor && (e.name === "ValidationException" || e.name === "SyntaxError" || e.message === "invalid cursor")) {
      return reply(400, { error: "invalid_cursor" });
    }
    throw err;
  }
  const unread = await countUnread();
  return reply(200, {
    notifications: page.items.map(toNotificationView),
    unread,
    next_cursor: page.next_cursor,
  });
}

async function readOne(id: string): Promise<APIGatewayProxyResultV2> {
  if (!isNotificationId(id)) return reply(404, { error: "not_found" });
  const readAt = await markNotificationRead(id);
  if (readAt === null) return reply(404, { error: "not_found" });
  return reply(200, { id, read_at: readAt });
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const routeKey = event.routeKey;
  try {
    if (!isIamAuthenticated(event)) {
      return reply(403, { error: "forbidden", detail: "notifications require AWS_IAM (SigV4)." });
    }
    if (routeKey === "GET /notifications") return await list(event);
    if (routeKey === "POST /notifications/read-all") return reply(200, { marked: await markAllNotificationsRead() });
    const id = event.pathParameters?.id;
    if (routeKey === "POST /notifications/{id}/read" && id) return await readOne(id);
    return reply(404, { error: "not_found", routeKey });
  } catch (err) {
    // The 500 envelope means the invocation itself succeeds, so Lambda's
    // Errors metric never sees this: count it ourselves for
    // WfNotificationsApiErrorsAlarm (template.yaml).
    console.error(JSON.stringify({ event: "wf_notifications_api_error", routeKey, error: String(err) }));
    await putCountMetric(NOTIFY_METRIC_NAMESPACE, "WfNotificationsApiErrors", 1);
    return reply(500, { error: "internal_error" });
  }
}
