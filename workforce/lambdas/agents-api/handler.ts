// wf-agents-api Lambda handler.
// Routes:
//   GET    /agents                          list (paginated, filterable)
//   POST   /agents                          create an agent — validated + audited (IAM-auth at API GW; ADR-0007 full CRUD)
//   GET    /public/workforce-summary     cached public KPI roll-up (kohuehara.xyz agent-workforce card)
//   GET    /stats                           dashboard aggregate — EXEC-ledger roll-up (runs/deliv/heat/trace; duration, not cost)
//   GET    /agents/{slug}                   single agent
//   GET    /agents/{slug}/executions        canonical activity ledger — EXEC rows via GSI1 (the agent-profile task log)
//   GET    /agents/{slug}/posts             per-agent activity feed (Epic-011 Story 5)
//   GET    /agents/{slug}/portfolio         per-client engagement records (Phase 7 PR5; ?project_id= required)
//   POST   /agents/{slug}/engagements       register a client-side engagement record (Phase 7 PR5; Bearer auth)
//   GET    /agents/{slug}/recall            semantic recall over the agent's ledger (?q=&k=; Epic-012 Story 1)
//   PATCH  /agents/{slug}                   config writes — operational + identity fields, validated + audited (IAM-auth at API GW; ADR-0007)
//   POST   /agents/{slug}/memory            memory-curation bounded write — ADR-0019 contract + shrink guard (ADR-0020; Bearer auth)
//   DELETE /agents/{slug}                   soft delete -> archived=true (IAM-auth at API GW)
//   GET    /agents/{slug}/audit             config-mutation audit trail, newest-first (ADR-0007)
//   GET    /docs/openapi                    OpenAPI 3.0 spec (YAML; source ./openapi.ts)
//   GET    /docs/api                        rendered API reference (Redoc HTML)
//   GET    /skills                          list of skills (archived hidden by default; ?include_archived=)
//   POST   /skills                          create a judgment-only skill (IAM-auth; ADR-0017)
//   GET    /skills/{name}                   single skill
//   GET    /skills/{name}/executions        per-skill run ledger via GSI2 (?agent=&from=&to=&status=)
//   PATCH  /skills/{name}                   judgment-config writes — validated + audited (IAM-auth at API GW; ADR-0008)
//   GET    /skills/{name}/audit             skill config-mutation audit trail, newest-first (ADR-0008)
//   GET    /projects                        list of projects (paginated, ?include_self=)
//   GET    /projects/{id}                  single project META + exec summary
//   GET    /projects/{id}/executions       ledger (paginated, ?from=&to=&status=&agent=&skill=)
//   PATCH  /projects/{id}                  status (archive/unarchive) + display-name rename (IAM-auth)
//   GET    /feed                            workforce activity feed, reverse-chrono (Epic-011 Story 5)
//   GET    /feed/{post_id}                  single post + full body (Epic-011 Story 5)
//   POST   /feed/operator                   operator posts to the feed (IAM-auth at API GW; operator-broadcast path)
//   PATCH  /feed/{post_id}                  hide a post (IAM-auth at API GW; Epic-011 Story 5)
//   GET    /threads                         operator inbox, reverse-chrono (Epic-013 Story 1; ?cursor=&page_size=&filter=unread|starred)
//   GET    /threads/{id}                    single thread + messages, S3-hydrated bodies (Epic-013 Story 1)
//   POST   /threads                         operator starts a thread (Epic-013 Story 2; AWS_IAM at GW)
//   POST   /threads/{id}/messages           operator appends a message (Epic-013 Story 2; AWS_IAM at GW)
//   POST   /threads/{id}/read               clear operator unread (Epic-013 Story 2; AWS_IAM at GW)
//   POST   /threads/{id}/star               set operator star (Epic-013 Story 2; AWS_IAM at GW)
//   POST   /boards/{id}/enter              guest enters a Q&A board: password + nickname → board token (ADR-0034; public)
//   GET    /boards/{id}                    board card + mentionable roster (board token)
//   GET    /boards/{id}/posts              newest page | ?after= poll tail (board token)
//   POST   /boards/{id}/posts              guest post; async-invokes wf-board-reply per @-mention (board token)
//   POST   /boards/{id}/posts/{post_id}/like  like / unlike as the token's nickname (board token)
//   PATCH  /boards/{id}/posts/{post_id}    operator hide/unhide (AWS_IAM at GW)
//   *      /feed/{post_id}/like, /feed/{post_id}/operator-like
//                                        NOT here — served by wf-feed-likes-api (../feed-likes-api/), same reason as rooms;
//   *      /rooms*                       NOT here — served by wf-rooms-api (../rooms-api/) behind the same HTTP API;
//                                         this function is at Lambda's 20 KB resource-policy cap (run 40126740456)
//
// See workforce/docs/epics/epic-007-agent-management-api.md (agents),
// workforce/docs/epics/epic-008-skill-repository.md (skills),
// workforce/docs/epics/epic-010-project-trust-boundary.md §10 (projects),
// and workforce/docs/epics/epic-011-agent-feed.md (feed) for the
// source-of-truth split and the IAM-auth boundary.
//
// Per Epic-010 §10, `POST /projects` is intentionally NOT exposed: new
// projects come from `workforce/projects/{id}/project.json` + a seed
// step, mirroring Epic-007's "creates via API are deliberately not
// exposed." (Project MEMBERSHIP was removed 2026-07-03 — every registered
// agent participates in every project; only `owner_agent` remains.)
//
// Per Epic-011 §6 + Story 5 (#132), `POST /feed` is similarly NOT
// exposed: posts originate from the runner only, never from the UI.
// The feed `GET` endpoints are public on the CORS gate
// (`workforce.kohuehara.xyz` only); `PATCH /feed/{post_id}` requires
// AWS_IAM (operator's `aws-vault` credentials) — the threat model is
// documented in PR #132 (workforce-internal; hostname-guess access is
// the accepted blast radius; mitigated by Story 4's hide primitive +
// Story 1's write-time guards).

import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import {
  type AgentMetaRow,
  type AgentOperational,
  type Stream,
  agentPk,
  toApiView,
} from "../shared/agent.js";
import {
  IDENTITY_PATCHABLE_FIELDS,
  validateAgentCreate,
  validateBudgetOverride,
  validateIdentityCoherence,
  validateIdentityPatch,
  W3_BUDGET_CAP_USD,
  type ConfigViolation,
} from "../shared/agent-config.js";
import {
  appendAgentAudit,
  diffChanges,
  listAgentAudit,
  type AgentAuditKind,
} from "../shared/agent-audit.js";
import {
  type SkillComputed,
  type SkillMetaRow,
  skillPk,
  toSkillApiView,
} from "../shared/skill-row.js";
import {
  SKILL_PATCHABLE_FIELDS,
  validateSkillCreate,
  validateSkillPatch,
  type SkillConfigViolation,
} from "../shared/skill-config.js";
import { appendSkillAudit, listSkillAudit } from "../shared/skill-audit.js";
import { appendProjectAudit, listProjectAudit } from "../shared/project-audit.js";
import {
  ConditionalCheckFailedException,
  conditionalPutItem,
  getItem,
  queryBySkPrefix,
  queryBySkPrefixPaged,
  scanAllPrefix,
  scanPrefix,
  updateOperational,
} from "../shared/ddb.js";
// Two budget-shaped types, deliberately from two modules (ren, #682 R4):
// `BudgetRow` here is the STORED shape (one agent's DDB ledger row, read by
// readBudgetBlock); `BudgetBlock` from ../shared/performance.js is the SERVED
// shape (the roster roll-up on the wire, mirrored client-side). Row in,
// block out — they are not two spellings of one thing.
import { budgetMonthKey, summariseBudgetRows, type BudgetRow } from "../shared/budget-schema.js";
import { isIsoTimestamp } from "../shared/timestamp.js";
import { parseEngagementNotice, type EngagementNotice } from "../shared/notify.js";
import {
  appendExecution,
  archive as archiveProject,
  asProjectId,
  getCredential,
  getProject,
  listExecutions,
  projectPk,
  patchMeta as patchProjectMeta,
  rename as renameProject,
  unarchive as unarchiveProject,
  type ArtifactRef,
  type ExecStatus,
  type ExecutionRow,
  type ExecutionSurface,
  type ProjectMetaRow,
} from "../shared/project.js";
import { REASON_CODES, type ReasonCode } from "../shared/reason-codes.js";
import { recordStreakEvent } from "../shared/streak.js";
import {
  type PerfHumanTouchRow,
  type PerfIdleRow,
  type PerfLifecycleRow,
  type PerfPrRow,
  type PerfRepoRow,
  type BudgetBlock,
  composeSeries,
  perfPk,
} from "../shared/performance.js";
import { recall, type RecallResult } from "../shared/recall.js";
import {
  MEMORY_BLOCK_MAX_CHARS,
  MEMORY_SHRINK_FLOOR,
  isSuspiciousShrink,
  validateMemoryDocument,
} from "../shared/memory-contract.js";
import { isValidEngagementToken } from "../shared/engagement-token.js";
import { isValidMemoryWriteToken } from "../shared/memory-write-token.js";
import { CREDENTIAL_TYPES } from "../shared/credential-injector.js";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  emitMalformedRow,
  isWellFormedAgentMeta,
  isWellFormedProjectMeta,
  isWellFormedSkillMeta,
} from "../shared/row-validators.js";
import { timingSafeEqual } from "node:crypto";
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  ResourceNotFoundException as SmResourceNotFoundException,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  BODY_PREVIEW_MAX_CHARS,
  FEED_OPERATOR_ID,
  createPost,
  fetchPostBody,
  getPost,
  hidePost,
  listAgentPosts,
  listFeed,
  toFeedPostApiView,
  toFeedPostListView,
  type FeedPostDetailView,
  type PostKind,
} from "../shared/post.js";
import {
  getThreadDetail,
  getThreadMeta,
  listInbox,
  toThreadSummaryView,
  createThread,
  sendMessage,
  markThreadRead,
  setThreadStar,
  pickRepliers,
  MESSAGING_OPERATOR_ID,
  THREAD_MESSAGES_PAGE_DEFAULT,
  type ThreadFilter,
} from "../shared/messaging.js";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { claimDispatchSlot, parseDispatchRequest, resolveDispatchTarget, selectDispatchAgents } from "../shared/dispatch.js";
import { isValidDispatchToken } from "../shared/dispatch-token.js";
import { DOCS_HTML, OPENAPI_YAML } from "./openapi.js";
import { handleBoardsRoute, type BoardReplyDispatch } from "./boards.js";
import { getProjectReportBody, listProjectReports } from "./reports.js";
import { openExternalPr } from "../shared/external-pr.js";
import { type GithubSecret } from "../shared/secrets.js";

// Secrets Manager path holding the feed-write capability token. The
// runner presents the same token (injected from this secret into its
// CCR task) as `Authorization: Bearer <token>`; POST /feed validates the
// incoming bearer against this. Single source of truth, read by two AWS
// principals (orchestrator to inject, this Lambda to validate). v1 scopes
// the capability to the agent-workforce project bag.
const FEED_WRITE_TOKEN_SECRET = "wf/projects/agent-workforce/workforce.feed_write_token";
let _feedWriteTokenCache: string | undefined;

// Secrets Manager path holding the engagement-write capability token.
// External clients (RepoA-style downstream repos) hold this token and
// present it as `Authorization: Bearer <token>` on POST /agents/{slug}/
// engagements. Single shared token per Phase 7 PR5 scope; per-project
// tokens are a future amendment (the operator decides distribution at
// single-operator scale, C-3). The engagement record's `project_id` is
// client-supplied — the operator's trust assumption is that only the
// project's trusted clients hold the token.
const ENGAGEMENT_WRITE_TOKEN_SECRET = "wf/api/engagements-write-token";
let _engagementWriteTokenCache: string | undefined;

// Secrets Manager path holding the memory-write capability token — the
// ADR-0020 static-secret FALLBACK path, superseded as primary by ADR-0021's
// per-fire DDB-minted token (shared/memory-write-token.ts). Kept alive
// exactly like ENGAGEMENT_WRITE_TOKEN_SECRET is kept alongside the dynamic
// engagement token: an operator/ad-hoc escape hatch, not the normal path.
// Whichever path authenticates, the token authorises exactly one mutation
// class — the `memory` profile block — and the route enforces the
// ADR-0019 content contract + the shrink guard server-side before writing.
const MEMORY_WRITE_TOKEN_SECRET = "wf/projects/agent-workforce/workforce.memory_write_token";
let _memoryWriteTokenCache: string | undefined;

const STAGE = process.env.STAGE ?? "dev";
// One client per cold start. Metric emission is best-effort — failures
// log but do NOT block the request (W-4 is preserved at the response
// level: a malformed row is skipped, not returned as garbage).
const cw = new CloudWatchClient({});
// One Secrets Manager client per cold start. Used only by the project
// credentials LIST route below (#158 PR-β A1). The Lambda's IAM grant
// is scoped to `wf/projects/*` so the client cannot describe anything
// outside the trust boundary.
const sm = new SecretsManagerClient({});

const PAGE_SIZE_DEFAULT = 25;
const PAGE_SIZE_MAX = 100;
const POST_KINDS: readonly PostKind[] = ["reflection", "friction", "improvement", "observation"];

const PATCHABLE_FIELDS: Array<keyof AgentOperational> = [
  "budget_monthly_usd_override",
  "paused",
  "archived",
];

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  try {
    const routeKey = event.routeKey;
    const method = event.requestContext.http.method;
    const path = event.requestContext.http.path;
    const slug = event.pathParameters?.slug;
    const skillName = event.pathParameters?.name;

    // Dispatch on routeKey (e.g. "GET /agents") rather than the raw
    // requestContext.http.path. The latter carries the stage prefix
    // when the API isn't on the $default stage — path becomes
    // "/prod/agents" — which would silently break list endpoints.
    // routeKey is the API GW HTTP API v2 route as configured.
    // Projects path uses a non-greedy `{id}` param. The greedy `{id+}`
    // proxy CANNOT be used here: a greedy parent (`GET /projects/{id+}`)
    // conflicts with its child routes (`/projects/{id}/executions` etc.) on
    // HTTP API import — API Gateway silently drops the children (no
    // warning), so they 404 in the live API even though CloudFormation
    // reports the stack IN_SYNC (drift detection doesn't compare routes
    // inside an ApiGatewayV2::Api body). Project ids that contain `/`
    // (e.g. `self/ren`) are percent-encoded by the client
    // (encodeProjectId = encodeURIComponent), so they still match a single
    // `{id}` segment; decodeURIComponent restores the raw id here.
    const rawProjectId = event.pathParameters?.id;
    const projectId = rawProjectId ? decodeURIComponent(rawProjectId) : undefined;
    const postId = event.pathParameters?.post_id;
    // Talent-messaging threads (Epic-013 Story 1) share the `{id}` path
    // param name with projects; thread ids are bare ULIDs (no `/`), so the
    // decodeURIComponent on rawProjectId is identity for them.
    const threadId = event.pathParameters?.id;

    // API reference (single source: ./openapi.ts — keep in lockstep with
    // this route table). Public reads; YAML + a Redoc shell.
    if (routeKey === "GET /docs/openapi") {
      return { statusCode: 200, headers: { "content-type": "application/yaml; charset=utf-8" }, body: OPENAPI_YAML };
    }
    if (routeKey === "GET /docs/api") {
      return { statusCode: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: DOCS_HTML };
    }
    if (routeKey === "GET /agents") return listAgents(event);
    // ADR-0007 Decision §2 sanctions full CRUD over identity fields; this
    // is the C. IAM-auth at API GW like the other config writes. `return
    // await` so the audit-append throw routes through the 500 mapping.
    if (routeKey === "POST /agents") return await createAgent(event);
    if (routeKey === "GET /stats") return listStats(event);
    // Public KPI card for kohuehara.xyz — the cached, projected-down
    // sibling of /stats (see getPublicSummary).
    if (routeKey === "GET /public/workforce-summary") return getPublicSummary();
    // Epic-016 Phase 2 — performance analytics (lifecycle funnel + PR
    // automation). Public read, same CORS-gated shape as /stats. Serves the
    // reducer's live lifecycle roll-up; 404 (→ client illustrative fallback)
    // until the first reducer run lands a PERF#{scope}/LIFECYCLE item.
    if (routeKey === "GET /performance") return getPerformanceRoute("workforce");
    if (routeKey === "GET /skills") return listSkills(event);
    // ADR-0017: API-first creation of judgment-only skills (IAM-auth).
    if (routeKey === "POST /skills") return await createSkill(event);
    if (routeKey === "GET /skills/{name}/executions" && skillName) return listSkillExecutions(skillName, event);
    if (routeKey === "GET /skills/{name}/audit" && skillName) return listSkillAuditRoute(skillName, event);
    if (routeKey === "GET /skills/{name}" && skillName) return getSkill(skillName);
    // ADR-0008: judgment-side skill fields are DDB-authoritative and
    // API-writable (IAM-auth). `return await` for the 500 mapping.
    if (routeKey === "PATCH /skills/{name}" && skillName) return await patchSkill(skillName, event);
    if (routeKey === "GET /agents/{slug}/executions" && slug) return listAgentExecutions(slug, event);
    // Phase 7 PR5 — engagements API (external-client read/write surface).
    // Portfolio is the public-facing display projection of executions filtered
    // to the calling client's project; engagements POST is the inbound write
    // path from client-side (RepoA) execution per the R-N1 amendment.
    if (routeKey === "GET /agents/{slug}/portfolio" && slug) return listAgentPortfolio(slug, event);
    if (routeKey === "POST /agents/{slug}/engagements" && slug) return await createEngagementRoute(slug, event);
    if (routeKey === "GET /agents/{slug}/recall" && slug) return getAgentRecall(slug, event);
    if (routeKey === "GET /agents/{slug}/posts" && slug) return listAgentPostsRoute(slug, event);
    if (routeKey === "GET /agents/{slug}/audit" && slug) return listAgentAuditRoute(slug, event);
    if (routeKey === "GET /agents/{slug}" && slug) return getAgent(slug);
    // `return await` so the audit-append throw (W-4 fail-loud contract,
    // see shared/agent-audit.ts) routes through the outer 500 mapping.
    if (routeKey === "PATCH /agents/{slug}" && slug) return await patchAgent(slug, event);
    // POST /agents/{slug}/memory — the memory-curation Cadence's bounded
    // write path (ADR-0020). Bearer-token auth at the handler layer (the
    // CCR session has no SigV4 creds), scoped to exactly one mutation
    // class: the `memory` profile block, behind the ADR-0019 content
    // contract + shrink guard. `return await` for the 500 mapping.
    if (routeKey === "POST /agents/{slug}/memory" && slug) return await updateMemoryRoute(slug, event);
    // POST /agents/{slug}/open-external-pr — Phase 7 PR6 runner dispatch
    // hookup. The CCR write-script calls this after the LLM generates the
    // PR body; the Lambda resolves the project's GitHub credential from
    // Secrets Manager and calls openExternalPr (R-N9 compliant). Auth:
    // same engagement-write bearer token the CCR session already holds.
    if (routeKey === "POST /agents/{slug}/open-external-pr" && slug) return await openExternalPrRoute(slug, event);
    if (routeKey === "DELETE /agents/{slug}" && slug) return await deleteAgent(slug, event);
    if (routeKey === "GET /projects") return listProjects(event);
    if (routeKey === "GET /projects/{id}/executions" && projectId) return listProjectExecutions(projectId, event);
    if (routeKey === "GET /projects/{id}/credentials" && projectId) return listProjectCredentials(projectId);
    if (routeKey === "GET /projects/{id}/reports" && projectId) return listProjectReportsRoute(projectId);
    if (routeKey === "GET /projects/{id}/reports/{slug}" && projectId && slug) return getProjectReportRoute(projectId, slug);
    if (routeKey === "GET /projects/{id}/performance" && projectId) return getPerformanceRoute(projectId);
    if (routeKey === "GET /projects/{id}/audit" && projectId) return listProjectAuditRoute(projectId, event);
    if (routeKey === "PATCH /projects/{id}" && projectId) return await patchProject(projectId, event);
    if (routeKey === "GET /projects/{id}" && projectId) return getProjectRoute(projectId, event);
    if (routeKey === "GET /feed") return listFeedRoute(event);
    if (routeKey === "GET /feed/{post_id}" && postId) return getFeedPostRoute(postId, event);
    // POST /feed is the runner's write path (Epic-011 feed-post → DDB).
    // Bearer-token auth at the handler layer (the CCR session has no
    // SigV4 creds, so AWS_IAM is not an option). `return await` so the
    // auth/validation throws route through the outer 500 mapping.
    if (routeKey === "POST /feed") return await createFeedPostRoute(event);
    // POST /feed/operator is the *human's* write path — the console's feed
    // composer. AWS_IAM at API GW (the operator's SigV4-signed browser
    // creds), same posture as the messaging writes; no bearer token exists
    // for it, so an agent holding the feed-write token cannot reach it.
    if (routeKey === "POST /feed/operator") return await createOperatorPostRoute(event);
    // `return await` (not bare `return`) is load-bearing: bare `return Promise` lets the
    // rejection escape the outer try/catch (Promise flattening on async returns). The
    // hide_helper_not_wired throw is what relies on this for the 500-mapping contract.
    if (routeKey === "PATCH /feed/{post_id}" && postId) return await patchFeedPostRoute(postId, event);
    // Talent messaging (Epic-013). Reads are public on the CORS gate;
    // the writes (Story 2, #249) sit behind the AWS_IAM authorizer at
    // API Gateway (decision D3), so the handler trusts the caller. `await`
    // on the writes so validation throws route through the 500 mapping.
    if (routeKey === "GET /threads") return listThreadsRoute(event);
    if (routeKey === "GET /threads/{id}" && threadId) return getThreadRoute(threadId, event);
    if (routeKey === "POST /threads") return await createThreadRoute(event);
    if (routeKey === "POST /threads/{id}/messages" && threadId) return await sendMessageRoute(threadId, event);
    if (routeKey === "POST /threads/{id}/read" && threadId) return await markReadRoute(threadId);
    if (routeKey === "POST /threads/{id}/star" && threadId) return await setStarRoute(threadId, event);
    // adr-0025 — on-demand fire of an already-declared binding. Same
    // bearer-token shape as POST /feed and POST /agents/{slug}/memory (the
    // caller is a CCR session with no SigV4 creds); the token is minted per
    // fire by the orchestrator into the task's credential bag.
    if (routeKey === "POST /dispatch") return await dispatchBindingRoute(event);

    // Q&A boards (ADR-0034). The literals stay here (not only in boards.ts)
    // because check-openapi-routes.mjs reads this file's routeKey set.
    if (
      routeKey === "POST /boards/{id}/enter" ||
      routeKey === "GET /boards/{id}" ||
      routeKey === "GET /boards/{id}/posts" ||
      routeKey === "POST /boards/{id}/posts" ||
      routeKey === "POST /boards/{id}/posts/{post_id}/like" ||
      routeKey === "PATCH /boards/{id}/posts/{post_id}"
    ) {
      const res = await handleBoardsRoute(routeKey, event, {
        dispatchReply: dispatchBoardReply,
        isIamAuthenticated,
      });
      if (res) return res;
    }

    return reply(404, { error: "route_not_found", routeKey, path, method });
  } catch (err) {
    return reply(500, {
      error: "internal",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function listAgents(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const wantArchived = qs.archived === "true";
  const filterStream = qs.stream as Stream | undefined;

  // Drain the whole AGENT#/META set (scanAllPrefix), never a single
  // Limit-capped scan window: a `scanPrefix` page bounds items EVALUATED,
  // not matched, so a paged list silently drops agents outside the first
  // window (FU-PROJ-SCAN — same root cause as the projects-console
  // disappearance). The roster is ≤ a few hundred at C-3 scale.
  const agentRows = await scanAllPrefix<AgentMetaRow>("AGENT#", "META");
  const wellFormedAgents = agentRows.filter((r) =>
    isWellFormedAgentMeta(r) ? true : (emitMalformedRow(r, "agent", cw, STAGE), false),
  );
  const items = wellFormedAgents
    .filter((r) => wantArchived || !r.archived)
    .filter((r) => !filterStream || r.streams.includes(filterStream))
    // The inline persona prompt (ADR-0007 step 2) and the profile decks
    // (step 6a) are KBs per agent — serve them on GET /agents/{slug},
    // keep the list payload lean. Org edges stay: the directory and the
    // manifest's org graph read them from the list. `about` is the
    // build-manifest's snippet derivation moved server-side (ADR-0008
    // Decision §7) so the live-reading SPA index doesn't need N detail
    // fetches just for the card blurbs.
    .map((r) => {
      const { system_prompt: _sp, jd: _jd, identity: _id, experience: _ex, memory: _me, ...lean } = toApiView(r);
      return { ...lean, about: pickAboutSnippet(r.system_prompt ?? "") };
    });

  // next_cursor retained for response-shape stability; the set is fully
  // drained above, so it is always absent (no client-side paging needed).
  return reply(200, { items, next_cursor: undefined });
}

/** First non-heading, non-framing prose paragraph of the persona prompt —
 *  the "about" blurb. Same derivation build-agent-manifest.mjs uses for
 *  the newsletter byline manifest; duplicated here because that script is
 *  build-time JS and this is the runtime path (ADR-0008 Decision §7). */
function pickAboutSnippet(md: string): string {
  const paragraphs = md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  for (const p of paragraphs) {
    if (p.startsWith("#")) continue;
    if (p.startsWith("You are")) continue;
    return p.replace(/\s+/g, " ").slice(0, 400);
  }
  return "";
}

async function getAgent(slug: string): Promise<APIGatewayProxyResultV2> {
  const row = await getItem<AgentMetaRow>(agentPk(slug), "META");
  if (!row) return reply(404, { error: "not_found", slug });
  return reply(200, { ...toApiView(row), about: pickAboutSnippet(row.system_prompt ?? "") });
}

// ─── GET /stats — dashboard aggregate (real EXEC-ledger roll-up) ─────────
//
// The console's /workforce landing page historically fell back to the
// static `public/workforce-mock-stats.json` because no live aggregate
// endpoint existed. This route replaces that with figures computed from
// the EXEC ledger (PROJECT#…/EXEC# via the GSI1 AGENT#{slug} partition):
// runs · MTD, deliverables · MTD, the 30-day heat strip, and the
// live-trace ribbon.
//
// Cost (ADR-0044, narrowing the earlier "no cost figures" rule): it reports
// ONE cost figure, the modelled month-to-date spend from the same
// readBudgetBlock() that GET /performance serves, as
// `totals.cost_this_month_usd` (+ `cost_updated_at`). It is modelled from
// each skill's declared cost_class, never metered: per-run token usage is
// not observable from the CCR execution path. There is deliberately no
// second derivation here, so /stats and /performance cannot disagree. An
// empty ledger month omits both fields (an unknown is never a measured
// zero, #661). Per-run token figures stay absent, and the 4th KPI is run
// DURATION (derivable from started_at / ended_at on every row).
// GET /public/workforce-summary stays cost-blind (ADR-0044, reaffirmed).

const STATS_HEAT_DAYS = 30;
const STATS_RECENT_RUNS = 8;
// Per-agent ledger read cap. The roster is single-operator-small; this is
// a generous ceiling that still bounds a pathological busy partition.
const STATS_PER_AGENT_EXEC_LIMIT = 1000;

/** Collapse the 4 EXEC statuses into the 3 the console paints. `skipped`
 *  is a clean no-op (not a failure), so it renders as non-throwing. */
function mapExecStatus(s: ExecStatus): "ok" | "throw" | "dlq" {
  return s === "throw" || s === "failed_artefact_redaction" ? "throw" : "ok";
}

/** Drop "dispatched" breadcrumb rows (FU-031 class B) from run aggregates. */
function excludeDispatched<T extends { status: ExecStatus }>(rows: T[]): T[] {
  return rows.filter((r) => r.status !== "dispatched");
}

/** Wall-clock run duration in seconds. Guards malformed / clock-skewed
 *  rows (missing or ended<started) to 0 rather than emitting a negative. */
function execDurationSeconds(r: ExecutionRow): number {
  const started = Date.parse(r.started_at);
  const ended = Date.parse(r.ended_at);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return 0;
  const secs = (ended - started) / 1000;
  return secs > 0 ? secs : 0;
}

async function listStats(
  _event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const now = new Date();
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthStartIso = new Date(monthStartMs).toISOString();

  // 30-day heat window: one bucket per UTC day, oldest-first, ending today.
  const dayMs = 24 * 60 * 60 * 1000;
  const todayMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const heatStartMs = todayMidnightMs - (STATS_HEAT_DAYS - 1) * dayMs;
  const days: string[] = [];
  for (let i = 0; i < STATS_HEAT_DAYS; i++) {
    days.push(new Date(heatStartMs + i * dayMs).toISOString().slice(0, 10));
  }

  // Read back to whichever window opens earlier (MTD vs the 30-day heat).
  const queryFromIso = new Date(Math.min(monthStartMs, heatStartMs)).toISOString();

  // Enumerate every agent META row, paginating the scan to completion — the
  // roster is small but a silently-truncated dashboard would be worse than
  // a slightly slower one.
  const agentRows: AgentMetaRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await scanPrefix<AgentMetaRow>("AGENT#", "META", 100, cursor);
    agentRows.push(...page.items);
    cursor = page.cursor;
  } while (cursor);

  interface AgentStat {
    paused: boolean;
    archived: boolean;
    last_run_at: string;
    last_run_status: "ok" | "throw" | "dlq";
    runs_this_month: number;
    deliv_this_month: number;
    compute_seconds_this_month: number;
    avg_duration_s: number;
  }
  const agents: Record<string, AgentStat> = {};
  const bySlug: Record<string, number[]> = {};
  const allRecent: Array<{
    slug: string;
    started_at: string;
    duration_s: number;
    status: "ok" | "throw" | "dlq";
    skill: string;
  }> = [];

  let totalRuns = 0;
  let totalDeliv = 0;
  let totalComputeSeconds = 0;
  let agentsRunning = 0;
  let agentsPaused = 0;
  let agentsThrowing = 0;

  for (const meta of agentRows) {
    const slug = meta.slug;
    // Archived agents stay on the roster (an all-zero heat row the operator
    // can see) but we skip the ledger read — they're retired, not idle.
    const rawRows = meta.archived
      ? []
      : await listExecutions({
          agent_slug: slug,
          from: queryFromIso,
          limit: STATS_PER_AGENT_EXEC_LIMIT,
        });
    // Legacy rows written before the write-path ISO guard may carry a
    // non-timestamp started_at; it would sort above every real run and be
    // reported as last_run_at. Drop (and log) them instead (W-4).
    // FU-031 class B: a "dispatched" breadcrumb is a fire marker, not a run —
    // it must not count as a run, heat, duration, recent run or last-run
    // status (an orphan would otherwise read as `last_run_status: ok`).
    const rows = excludeDispatched(dropInvalidStartedAt(rawRows, slug, "stats"));
    // Don't depend on the caller's ordering for the "last run" pick — sort
    // newest-first explicitly (the live path already does, but the unit
    // mock doesn't, and the cost is trivial).
    rows.sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0));

    const heat = new Array<number>(STATS_HEAT_DAYS).fill(0);
    let runsThisMonth = 0;
    let delivThisMonth = 0;
    let computeThisMonth = 0;

    for (const r of rows) {
      const tsMs = Date.parse(r.started_at);
      if (Number.isFinite(tsMs)) {
        const idx = Math.floor((tsMs - heatStartMs) / dayMs);
        if (idx >= 0 && idx < STATS_HEAT_DAYS) heat[idx] = (heat[idx] ?? 0) + 1;
      }
      if (r.started_at >= monthStartIso) {
        runsThisMonth += 1;
        // Delivered = any status:ok EXEC — the SAME definition the Epic-016
        // lifecycle funnel uses (performance-reducer Phase 3, epic-016 §"Phase
        // 3"). Phase 3 widened "delivered" off "status:ok + artifact_ref" so
        // artefact-less engagements (pr-review/route — the bulk of review-heavy
        // work) count; this card was the last surface still on the old
        // file-artefact-only rule, so it under-reported. One predicate, one
        // meaning of "delivered" across every surface.
        if (r.status === "ok") delivThisMonth += 1;
        computeThisMonth += execDurationSeconds(r);
      }
      allRecent.push({
        slug,
        started_at: r.started_at,
        duration_s: Math.round(execDurationSeconds(r)),
        status: mapExecStatus(r.status),
        skill: r.skill_name,
      });
    }

    bySlug[slug] = heat;

    const lastRow = rows[0];
    const lastRunStatus = lastRow
      ? mapExecStatus(lastRow.status)
      : meta.last_run_status === "throw" || meta.last_run_status === "dlq"
        ? "throw"
        : "ok";
    const avgDurationS = runsThisMonth > 0 ? computeThisMonth / runsThisMonth : 0;

    agents[slug] = {
      paused: meta.paused,
      archived: meta.archived,
      last_run_at: lastRow?.started_at ?? (isIsoTimestamp(meta.last_run_at) ? meta.last_run_at : ""),
      last_run_status: lastRunStatus,
      runs_this_month: runsThisMonth,
      deliv_this_month: delivThisMonth,
      compute_seconds_this_month: Math.round(computeThisMonth),
      avg_duration_s: Math.round(avgDurationS),
    };

    // Status rollup — mirrors deriveStatus() on the client (throwing wins
    // over paused; archived agents count in none of the three).
    if (!meta.archived) {
      if (lastRunStatus === "throw") agentsThrowing += 1;
      else if (meta.paused) agentsPaused += 1;
      else agentsRunning += 1;
    }

    totalRuns += runsThisMonth;
    totalDeliv += delivThisMonth;
    totalComputeSeconds += computeThisMonth;
  }

  allRecent.sort((a, b) =>
    a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0,
  );

  // Same reader as GET /performance (ADR-0044): no parallel cost derivation.
  const budget = await readBudgetBlock();

  return reply(200, {
    generated_at: now.toISOString(),
    month: monthStartIso.slice(0, 7),
    totals: {
      ...(budget
        ? { cost_this_month_usd: budget.modelled_usd, cost_updated_at: budget.updated_at }
        : {}),
      agents_running: agentsRunning,
      agents_paused: agentsPaused,
      agents_throwing: agentsThrowing,
      runs_this_month: totalRuns,
      deliv_count_this_month: totalDeliv,
      compute_seconds_this_month: Math.round(totalComputeSeconds),
      avg_duration_s: totalRuns > 0 ? Math.round(totalComputeSeconds / totalRuns) : 0,
    },
    agents,
    activity: { days, by_slug: bySlug },
    recent_runs: allRecent.slice(0, STATS_RECENT_RUNS),
  });
}

// ─── GET /public/workforce-summary — public KPI card (kohuehara.xyz) ────
//
// The portfolio site at https://kohuehara.xyz renders a "working with
// agents" section: how many agents ran today, how much work the workforce
// executed over the past week, how many hours of agent compute went into
// this month. That page is an anonymous, high-fan-out surface, so it needs
// an endpoint that is:
//
//   (a) small — a phone on a cold network shouldn't download the ~17 KB
//       operator dashboard payload to paint six numbers;
//   (b) cheap — GET /stats fans out one ledger query per agent (4–6 s,
//       ~60 DDB queries per call). Paying that per visitor is the wrong
//       cost shape for a public page.
//
// So this route computes the same EXEC-ledger roll-up, projects it down to
// the public KPI set, and memoises the result per Lambda container for
// PUBLIC_SUMMARY_TTL_MS. Freshness is advertised in the payload
// (`generated_at` + `cache_ttl_seconds`) rather than implied.
//
// Same C-1 rule as /stats: NO cost or token figures. Per-run token usage
// isn't observable from the CCR execution path, so publishing a dollar
// number on the public site would be fabricated truth. The honest compute
// proxy is wall-clock run duration, surfaced as hours.
//
// Everything here is already public through GET /agents + GET /stats — the
// route adds no new disclosure, only a cheaper shape.

const PUBLIC_SUMMARY_TTL_MS = 5 * 60 * 1000;
const PUBLIC_SUMMARY_HEAT_DAYS = 30;
const PUBLIC_SUMMARY_WEEK_DAYS = 7;
const PUBLIC_SUMMARY_RECENT = 8;
const PUBLIC_SUMMARY_TOP_SKILLS = 5;

interface PublicSummaryWindow {
  /** Inclusive UTC date the window opens on (YYYY-MM-DD). */
  from: string;
  runs: number;
  deliverables: number;
  agents_active: number;
  compute_hours: number;
}

/**
 * Filter out EXEC rows whose `started_at` is not an ISO instant, logging each
 * one so the bad row stays visible for cleanup. Aggregates must not let one
 * malformed legacy row poison "last run" / recent-runs for the whole page.
 */
function dropInvalidStartedAt<T extends { started_at: string; sk?: string }>(
  rows: T[],
  slug: string,
  surface: string,
): T[] {
  return rows.filter((r) => {
    if (isIsoTimestamp(r.started_at)) return true;
    console.warn(
      JSON.stringify({ evt: "exec-invalid-started-at", surface, agent_slug: slug, sk: r.sk, started_at: r.started_at }),
    );
    return false;
  });
}

interface PublicSummary {
  generated_at: string;
  cache_ttl_seconds: number;
  roster: { agents_total: number; agents_active_today: number };
  today: PublicSummaryWindow & { date: string };
  week: PublicSummaryWindow;
  month: PublicSummaryWindow & { month: string };
  activity_30d: Array<{ date: string; runs: number }>;
  top_skills_7d: Array<{ skill: string; runs: number }>;
  recent_runs: Array<{
    agent: string;
    name: string;
    role: string;
    skill: string;
    started_at: string;
    duration_s: number;
    status: "ok" | "throw" | "dlq";
  }>;
}

let _publicSummaryCache: { expires_at: number; body: PublicSummary } | undefined;

/** Test seam — the module-level memo would otherwise leak between cases.
 *  Not reachable over HTTP; the route never invalidates on demand. */
export function __clearPublicSummaryCache(): void {
  _publicSummaryCache = undefined;
}

/** One accumulator per reporting window (today / 7d / MTD). */
class PublicWindowAcc {
  runs = 0;
  deliverables = 0;
  computeSeconds = 0;
  readonly agents = new Set<string>();

  add(slug: string, row: ExecutionRow, durationS: number): void {
    this.runs += 1;
    if (row.status === "ok") this.deliverables += 1;
    this.computeSeconds += durationS;
    this.agents.add(slug);
  }

  view(from: string): PublicSummaryWindow {
    return {
      from,
      runs: this.runs,
      deliverables: this.deliverables,
      agents_active: this.agents.size,
      // One decimal: "494.0 hours" reads as a measured figure, and the
      // rounding never inflates a small window to a bogus whole hour.
      compute_hours: Math.round((this.computeSeconds / 3600) * 10) / 10,
    };
  }
}

async function computePublicSummary(now: Date): Promise<PublicSummary> {
  const dayMs = 24 * 60 * 60 * 1000;
  const todayMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const weekStartMs = todayMidnightMs - (PUBLIC_SUMMARY_WEEK_DAYS - 1) * dayMs;
  const heatStartMs = todayMidnightMs - (PUBLIC_SUMMARY_HEAT_DAYS - 1) * dayMs;
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);

  const todayIso = new Date(todayMidnightMs).toISOString();
  const weekStartIso = new Date(weekStartMs).toISOString();
  const monthStartIso = new Date(monthStartMs).toISOString();
  // Read back to whichever window opens earliest (MTD vs the 30-day strip).
  const queryFromIso = new Date(Math.min(monthStartMs, heatStartMs)).toISOString();

  const days: string[] = [];
  for (let i = 0; i < PUBLIC_SUMMARY_HEAT_DAYS; i++) {
    days.push(new Date(heatStartMs + i * dayMs).toISOString().slice(0, 10));
  }
  const heat = new Array<number>(PUBLIC_SUMMARY_HEAT_DAYS).fill(0);

  // Paginate the roster scan to completion — a silently truncated public
  // number is worse than a slightly slower cache miss (C-4).
  const agentRows: AgentMetaRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await scanPrefix<AgentMetaRow>("AGENT#", "META", 100, cursor);
    agentRows.push(...page.items);
    cursor = page.cursor;
  } while (cursor);

  const today = new PublicWindowAcc();
  const week = new PublicWindowAcc();
  const month = new PublicWindowAcc();
  const skills7d = new Map<string, number>();
  const recent: PublicSummary["recent_runs"] = [];

  let agentsTotal = 0;

  for (const meta of agentRows) {
    if (meta.archived) continue;
    agentsTotal += 1;
    const slug = meta.slug;
    const rows = excludeDispatched(
      dropInvalidStartedAt(
        await listExecutions({
          agent_slug: slug,
          from: queryFromIso,
          limit: STATS_PER_AGENT_EXEC_LIMIT,
        }),
        slug,
        "public-summary",
      ),
    );

    for (const r of rows) {
      const tsMs = Date.parse(r.started_at);
      const durationS = execDurationSeconds(r);
      if (Number.isFinite(tsMs)) {
        const idx = Math.floor((tsMs - heatStartMs) / dayMs);
        if (idx >= 0 && idx < PUBLIC_SUMMARY_HEAT_DAYS) heat[idx] = (heat[idx] ?? 0) + 1;
      }
      if (r.started_at >= todayIso) today.add(slug, r, durationS);
      if (r.started_at >= weekStartIso) {
        week.add(slug, r, durationS);
        skills7d.set(r.skill_name, (skills7d.get(r.skill_name) ?? 0) + 1);
      }
      if (r.started_at >= monthStartIso) month.add(slug, r, durationS);

      recent.push({
        agent: slug,
        name: meta.first_name ?? slug,
        role: meta.role ?? "",
        skill: r.skill_name,
        started_at: r.started_at,
        duration_s: Math.round(durationS),
        status: mapExecStatus(r.status),
      });
    }
  }

  recent.sort((a, b) =>
    a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0,
  );

  const topSkills = [...skills7d.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, PUBLIC_SUMMARY_TOP_SKILLS)
    .map(([skill, runs]) => ({ skill, runs }));

  return {
    generated_at: now.toISOString(),
    cache_ttl_seconds: PUBLIC_SUMMARY_TTL_MS / 1000,
    roster: { agents_total: agentsTotal, agents_active_today: today.agents.size },
    today: { ...today.view(todayIso.slice(0, 10)), date: todayIso.slice(0, 10) },
    week: week.view(weekStartIso.slice(0, 10)),
    month: { ...month.view(monthStartIso.slice(0, 10)), month: monthStartIso.slice(0, 7) },
    activity_30d: days.map((date, i) => ({ date, runs: heat[i] ?? 0 })),
    top_skills_7d: topSkills,
    recent_runs: recent.slice(0, PUBLIC_SUMMARY_RECENT),
  };
}

async function getPublicSummary(): Promise<APIGatewayProxyResultV2> {
  const now = new Date();
  if (_publicSummaryCache && _publicSummaryCache.expires_at > now.getTime()) {
    return reply(200, _publicSummaryCache.body);
  }
  const body = await computePublicSummary(now);
  _publicSummaryCache = { expires_at: now.getTime() + PUBLIC_SUMMARY_TTL_MS, body };
  return reply(200, body);
}

// ADR-0007: PATCH /agents/{slug} is the single write path for agent config.
// Operational fields (paused / archived / budget override) behave as before;
// identity fields (model, bindings, streams, …) became writable when the
// DDB row was promoted to the authoritative store. Every accepted mutation:
//   1. passes write-time validation (shared/agent-config.ts) — the schema
//      checks that used to run in CI plus the blast-radius guards;
//   2. appends an AUDIT# item (shared/agent-audit.ts) — the git-history
//      replacement the weekly review digest compiles.
// (The step-1..6a transitional machinery — config_owner stamping and the
// identity_hash write condition that guarded against a concurrent seed —
// retired with the seed itself in step 6b. This Lambda is the only writer.)
async function patchAgent(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return reply(400, { error: "missing_body" });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const patch: Record<string, unknown> = {};
  const identityKeys: string[] = [];
  const invalid: string[] = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (PATCHABLE_FIELDS.includes(k as keyof AgentOperational)) {
      patch[k] = v;
    } else if ((IDENTITY_PATCHABLE_FIELDS as readonly string[]).includes(k)) {
      patch[k] = v;
      identityKeys.push(k);
    } else {
      invalid.push(k);
    }
  }
  if (invalid.length > 0) {
    return reply(400, {
      error: "non_patchable_fields",
      detail: `the following fields are immutable or computed and cannot be PATCHed: ${invalid.join(", ")}`,
      patchable: [...PATCHABLE_FIELDS, ...IDENTITY_PATCHABLE_FIELDS],
    });
  }
  if (Object.keys(patch).length === 0) {
    return reply(400, { error: "empty_patch" });
  }

  const existing = await getItem<AgentMetaRow>(agentPk(slug), "META");
  if (!existing) return reply(404, { error: "not_found", slug });

  const violations: ConfigViolation[] = [];
  const budgetTouched =
    "budget_monthly_usd_default" in patch || "budget_monthly_usd_override" in patch;
  const otherAgentsEffectiveBudgetUsd = budgetTouched
    ? await sumOtherEffectiveBudgets(slug)
    : 0;

  if (identityKeys.length > 0) {
    const { skillOwners, skillStatus, skillConfigSchema } = await buildSkillLookups(patch.bindings);
    violations.push(
      ...validateIdentityPatch(patch, { otherAgentsEffectiveBudgetUsd, skillOwners, skillStatus, skillConfigSchema }),
    );
    // S19 (ML-014): role and the prompt's header title are two copies of one
    // fact — when either is written, they must agree on the EFFECTIVE row.
    if ("role" in patch || "system_prompt" in patch) {
      violations.push(
        ...validateIdentityCoherence({ ...(existing as unknown as Record<string, unknown>), ...patch }),
      );
    }
  }
  if ("budget_monthly_usd_override" in patch) {
    // The override is the effective budget when set, so it is what counts
    // against the W-3 headroom (a default sent in the same PATCH is checked
    // by validateIdentityPatch against the same sum, conservatively).
    violations.push(
      ...validateBudgetOverride(patch.budget_monthly_usd_override, {
        otherAgentsEffectiveBudgetUsd,
      }),
    );
  }
  if ("paused" in patch && typeof patch.paused !== "boolean") {
    violations.push({ rule: "S12-paused", field: "paused", msg: "paused must be a boolean" });
  }
  if ("archived" in patch && typeof patch.archived !== "boolean") {
    violations.push({ rule: "S13-archived", field: "archived", msg: "archived must be a boolean" });
  }
  if (violations.length > 0) {
    return reply(422, { error: "config_validation_failed", violations });
  }

  const changes = diffChanges(existing as unknown as Record<string, unknown>, patch);
  if (changes.length === 0) {
    // Patch re-sends current values; nothing to write, nothing to audit.
    return reply(200, toApiView(existing));
  }

  const kind: AgentAuditKind = identityKeys.length > 0 ? "identity" : "operational";
  const updated = await updateOperational<AgentMetaRow>(agentPk(slug), "META", patch);
  await appendAgentAudit(slug, actorFromEvent(event), kind, changes);
  return reply(200, toApiView(updated));
}

// ADR-0007: POST /agents — create a new agent META row. Identity fields
// come from the body (same writable set as PATCH, plus the immutable slug);
// `created_at` and the operational/computed slices are server-initialised.
// Validation reuses the PATCH rules (shared/agent-config.ts) so a created
// row can never carry config a PATCH would have rejected, including the
// W-3 aggregate budget ceiling. The put is conditional on the slug not
// existing (409 on duplicate — a create is never an update), and every
// accepted create appends a kind="create" AUDIT item.
async function createAgent(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return reply(400, { error: "missing_body" });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const writable = ["slug", ...IDENTITY_PATCHABLE_FIELDS] as readonly string[];
  const invalid = Object.keys(parsed).filter((k) => !writable.includes(k));
  if (invalid.length > 0) {
    return reply(400, {
      error: "non_writable_fields",
      detail: `the following fields are server-set or computed and cannot be supplied on create: ${invalid.join(", ")}`,
      writable: [...writable],
    });
  }

  const slug = typeof parsed.slug === "string" ? parsed.slug : "";
  const otherAgentsEffectiveBudgetUsd = await sumOtherEffectiveBudgets(slug);
  const { skillOwners, skillStatus, skillConfigSchema } = await buildSkillLookups(parsed.bindings);
  const violations = validateAgentCreate(parsed, {
    otherAgentsEffectiveBudgetUsd,
    skillOwners,
    skillStatus,
    skillConfigSchema,
  });
  if (violations.length > 0) {
    return reply(422, { error: "config_validation_failed", violations });
  }

  const now = new Date().toISOString();
  const row: AgentMetaRow = {
    ...(parsed as unknown as Omit<AgentMetaRow, "pk" | "sk" | "created_at" | "updated_at" | "paused" | "archived" | "runs_this_month" | "cost_this_month_usd" | "deliv_count_total">),
    pk: agentPk(slug),
    sk: "META",
    // Day-resolution created_at matches the rows the retired seed wrote.
    created_at: now.slice(0, 10),
    updated_at: now,
    paused: false,
    archived: false,
    runs_this_month: 0,
    cost_this_month_usd: 0,
    deliv_count_total: 0,
  };

  try {
    await conditionalPutItem(row, "attribute_not_exists(pk)");
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      return reply(409, { error: "already_exists", slug });
    }
    throw err;
  }

  // diffChanges against an empty row records every supplied field as
  // null→value, with the long-string digest applied to system_prompt.
  await appendAgentAudit(slug, actorFromEvent(event), "create", diffChanges({}, parsed));
  return reply(201, toApiView(row));
}

async function deleteAgent(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const existing = await getItem<AgentMetaRow>(agentPk(slug), "META");
  if (!existing) return reply(404, { error: "not_found", slug });
  if (existing.archived) {
    return reply(200, { ...toApiView(existing), already_archived: true });
  }
  const updated = await updateOperational<AgentMetaRow>(agentPk(slug), "META", {
    archived: true,
  });
  await appendAgentAudit(slug, actorFromEvent(event), "operational", [
    { field: "archived", before: false, after: true },
  ]);
  return reply(200, toApiView(updated));
}

// IAM principal from the API GW HTTP API authorizer context. PATCH/DELETE
// sit behind AWS_IAM, so this is the operator's (or a future role's) ARN;
// it lands in the AUDIT item as the actor.
function actorFromEvent(event: APIGatewayProxyEventV2): string {
  const iam = (
    event.requestContext as unknown as {
      authorizer?: { iam?: { userArn?: string } };
    }
  ).authorizer?.iam;
  return iam?.userArn ?? "operator";
}

// Sum of effective (override ?? default) monthly budgets across all OTHER
// non-archived agents — the W-3 aggregate context for budget writes. Pages
// the full AGENT#/META scan; at C-3 scale this is one page.
async function sumOtherEffectiveBudgets(slug: string): Promise<number> {
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await scanPrefix<AgentMetaRow>("AGENT#", "META", PAGE_SIZE_MAX, cursor);
    for (const row of page.items) {
      if (row.slug === slug || row.archived) continue;
      total += row.budget_monthly_usd_override ?? row.budget_monthly_usd_default;
    }
    cursor = page.cursor;
  } while (cursor);
  return total;
}

// Prefetch SKILL#{name}/META owners for every skill named in a prospective
// bindings[] write, so the pure validator can cross-check existence and
// ownership without doing I/O itself.
async function buildSkillLookups(
  bindings: unknown,
): Promise<{
  skillOwners: (name: string) => readonly string[] | undefined;
  skillStatus: (name: string) => string | undefined;
  skillConfigSchema: (name: string) => import("../shared/skill.js").ConfigSchema | undefined;
}> {
  const owners = new Map<string, readonly string[] | undefined>();
  const status = new Map<string, string | undefined>();
  const configSchemas = new Map<
    string,
    import("../shared/skill.js").ConfigSchema | undefined
  >();
  if (Array.isArray(bindings)) {
    const names = [
      ...new Set(
        bindings
          .map((b) => (typeof b === "object" && b !== null ? (b as { skill?: unknown }).skill : undefined))
          .filter((s): s is string => typeof s === "string"),
      ),
    ];
    await Promise.all(
      names.map(async (name) => {
        const row = await getItem<SkillMetaRow>(skillPk(name), "META");
        owners.set(name, row ? (row.owners ?? []) : undefined);
        status.set(name, row?.status);
        configSchemas.set(name, row?.config_schema);
      }),
    );
  }
  return {
    skillOwners: (name) => owners.get(name),
    skillStatus: (name) => status.get(name),
    skillConfigSchema: (name) => configSchemas.get(name),
  };
}

async function listAgentAuditRoute(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const pageSize = Math.min(
    Math.max(parseInt(qs.page_size ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const existing = await getItem<AgentMetaRow>(agentPk(slug), "META");
  if (!existing) return reply(404, { error: "not_found", slug });
  const page = await listAgentAudit(slug, pageSize, qs.cursor);
  return reply(200, { items: page.items, next_cursor: page.cursor });
}

/**
 * GET /projects/{id}/audit — the project config trail (ADR-0029).
 *
 * Wired here rather than left as a follow-up: an audit trail nothing can read
 * is not an audit trail, and the agent equivalent (`GET /agents/{slug}/audit`)
 * has had one since ADR-0007. Public, like the other project reads and like
 * the agent trail: the rows carry field names, an actor ARN and timestamps,
 * not credential values.
 */
async function listProjectAuditRoute(
  rawId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const pageSize = Math.min(
    Math.max(parseInt(qs.page_size ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const id = asProjectId(rawId);
  const existing = await getProject(id);
  if (!existing) return reply(404, { error: "not_found", project_id: rawId });
  const page = await listProjectAudit(id, pageSize, qs.cursor);
  return reply(200, { items: page.items, next_cursor: page.cursor });
}

// ----- Skills (Epic-008 PR-D) -----

// #767: `invocations_this_month` / `last_invoked_at` on the stored SKILL#
// row are write-only — every call site sets them to a literal 0 / absent
// (skill-row.ts's own comment names them "written by future stats
// aggregator") and nothing ever increments them, so they read as zero
// forever regardless of real activity. Rather than add a second,
// independently-drifting counter (an incrementing write here would need
// its own "first call of a new month" reset, the exact class of bug this
// issue warns against), this computes both fields fresh from the
// GSI2-backed EXEC ledger (`listExecutions({skill_name})`) on every read.
// A skill genuinely never invoked still reads 0 — a skill that ran gets
// the real count.
//
// **pr-remediate cycle 1 (findings A1/A2):** unlike `/stats`'s
// `listExecutions({agent_slug, from: queryFromIso, limit})` (bounded by the
// window it answers), the original version here queried with no `from` at
// all — reading up to `SKILL_ACTIVITY_EXEC_LIMIT` (1000) EXEC rows from the
// skill's entire lifetime on every `GET /skills` call, just to find one row
// (`last_invoked_at`). Split into two independently-bounded queries:
// `limit: 1` (DDB applies `Limit` server-side on the newest-first GSI2
// query, so this is a single-item read regardless of the skill's total
// history) for the last invocation, and a `from`-bounded query for the
// month count — the same bounding shape `/stats` uses, applied to a
// per-skill scope instead of a per-agent one. Also wrapped in try/catch: a
// single skill's ledger query failing now degrades that one row to its
// stored (stale) fields rather than failing the whole `GET /skills` list,
// matching the endpoint's pre-existing resilience (a scan-then-read shape
// where one bad row was never able to take down the list).
const SKILL_ACTIVITY_LATEST_PROBE = 20; // page for the latest non-breadcrumb row
const SKILL_ACTIVITY_EXEC_LIMIT = 1000; // generous ceiling, mirrors STATS_PER_AGENT_EXEC_LIMIT

async function computeSkillActivity(
  name: string,
): Promise<Pick<SkillComputed, "invocations_this_month" | "last_invoked_at"> | null> {
  try {
    const now = new Date();
    const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const [latestPage, thisMonthRaw] = await Promise.all([
      // Newest-first (listExecutions' contract) with a small bounded page —
      // DDB applies `Limit` before returning, so this stays a cheap read even
      // when the skill has thousands of historical EXEC rows. It is a page,
      // not a single row, because `dispatched` breadcrumbs (FU-031 class B)
      // sit at the head of the ledger and are not invocations: a `limit: 1`
      // read would return the breadcrumb and report it as the last invocation.
      listExecutions({ skill_name: name, limit: SKILL_ACTIVITY_LATEST_PROBE }),
      listExecutions({ skill_name: name, from: monthStartIso, limit: SKILL_ACTIVITY_EXEC_LIMIT }),
    ]);
    const thisMonth = excludeDispatched(thisMonthRaw);
    // Fall back to the month window when every row in the probe page is a
    // breadcrumb (e.g. a burst of fires with no engagement yet).
    const latest = excludeDispatched(latestPage)[0] ?? thisMonth[0];
    return {
      invocations_this_month: thisMonth.length,
      last_invoked_at: latest?.started_at,
    };
  } catch (err) {
    console.error(`computeSkillActivity(${name}): EXEC ledger read failed, degrading to stored fields`, err);
    return null;
  }
}

/** Merge a computed activity result into an API view; `null` (ledger read
 *  failed — A2) means keep the row's own stored fields rather than
 *  overwrite them with a partial/undefined value. */
function withSkillActivity<T extends SkillComputed>(
  view: T,
  activity: Pick<SkillComputed, "invocations_this_month" | "last_invoked_at"> | null,
): T {
  return activity ? { ...view, ...activity } : view;
}

async function listSkills(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const filterStatus = qs.status as "active" | "stale" | "deprecated" | "archived" | undefined;
  const filterOwner = qs.owner; // agent slug — show skills the given agent owns
  // Archived skills are soft-deleted: hidden from the default list. They
  // reappear with ?include_archived=true, or when explicitly requested via
  // ?status=archived (asking for them IS opting in).
  const includeArchived = qs.include_archived === "true" || filterStatus === "archived";

  // Drain the whole SKILL#/META set (see scanAllPrefix / FU-PROJ-SCAN): a
  // Limit-capped scan window would hide skills that scan past it.
  const skillRows = await scanAllPrefix<SkillMetaRow>("SKILL#", "META");
  const wellFormedSkills = skillRows.filter((r) =>
    isWellFormedSkillMeta(r) ? true : (emitMalformedRow(r, "skill", cw, STAGE), false),
  );
  const filtered = wellFormedSkills
    .filter((r) => includeArchived || r.status !== "archived")
    .filter((r) => !filterStatus || r.status === filterStatus)
    .filter((r) => !filterOwner || r.owners.includes(filterOwner));
  const items = await Promise.all(
    filtered.map(async (r) => withSkillActivity(toSkillApiView(r), await computeSkillActivity(r.name))),
  );

  // Fully drained above — next_cursor retained for shape, always absent.
  return reply(200, { items, next_cursor: undefined });
}

async function getSkill(name: string): Promise<APIGatewayProxyResultV2> {
  const row = await getItem<SkillMetaRow>(skillPk(name), "META");
  if (!row) return reply(404, { error: "not_found", name });
  return reply(200, withSkillActivity(toSkillApiView(row), await computeSkillActivity(name)));
}

// ADR-0017: POST /skills — API-first creation of a JUDGMENT-ONLY skill
// (name/description/body + display_name/status/cost_class/owners/
// improvement_agent). No write-script, no requires[], no deliverable, no
// archetype — those are code / the credential trust boundary and still
// enter via the git scaffold (cadence-forge). IAM-auth at the gateway;
// validated by shared/skill-config.ts:validateSkillCreate; audited like
// every other config mutation. This is the "create + bind in 5 minutes"
// path: POST /skills, then PATCH /agents/{slug} bindings[].
async function createSkill(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return reply(400, { error: "missing_body" });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  // Owners / improvement-agent existence cross-check against live AGENT rows.
  const candidateSlugs = new Set<string>();
  if (Array.isArray(parsed.owners)) {
    for (const o of parsed.owners) if (typeof o === "string") candidateSlugs.add(o);
  }
  if (typeof parsed.improvement_agent === "string") candidateSlugs.add(parsed.improvement_agent);
  const stateMap = new Map<string, "active" | "archived">();
  await Promise.all(
    [...candidateSlugs].map(async (slug) => {
      const row = await getItem<AgentMetaRow>(agentPk(slug), "META");
      if (row) stateMap.set(slug, row.archived ? "archived" : "active");
    }),
  );

  const violations = validateSkillCreate(parsed, {
    agentState: (slug) => stateMap.get(slug),
  });
  if (violations.length > 0) {
    return reply(422, { error: "config_validation_failed", violations });
  }

  const name = parsed.name as string;
  const now = new Date().toISOString();
  const row: SkillMetaRow = {
    pk: skillPk(name),
    sk: "META",
    name,
    display_name: typeof parsed.display_name === "string" ? parsed.display_name.trim() : undefined,
    description: parsed.description as string,
    body: parsed.body as string,
    version: typeof parsed.version === "string" ? parsed.version : "0.1.0",
    status: (parsed.status as SkillMetaRow["status"]) ?? "active",
    cost_class: (parsed.cost_class as SkillMetaRow["cost_class"]) ?? "small",
    owners: parsed.owners as string[],
    improvement_agent: (parsed.improvement_agent as string | null | undefined) ?? null,
    created_at: now.slice(0, 10),
    updated_at: now,
    identity_hash: "api", // no git seed identity for API-born skills
    invocations_this_month: 0,
  };

  try {
    await conditionalPutItem(row, "attribute_not_exists(pk)");
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      return reply(409, { error: "already_exists", name });
    }
    throw err;
  }

  await appendSkillAudit(name, actorFromEvent(event), diffChanges({}, parsed));
  // pr-remediate cycle 1 (finding M1): mirror listSkills/getSkill's computed
  // view rather than the bare stored literal, for response-shape consistency
  // across all four skill routes — a freshly created row has no EXEC rows
  // yet, so this resolves to the same {0, undefined} the literal already
  // held, but it no longer *assumes* that instead of computing it.
  return reply(201, withSkillActivity(toSkillApiView(row), await computeSkillActivity(name)));
}

// ADR-0017 observability: GET /skills/{name}/executions — the per-skill run
// ledger (the CloudWatch-for-skills read). Backed by GSI2
// (gsi2pk=SKILL#{name}, gsi2sk=started_at) so ?from/?to push down to DDB;
// ?agent= and ?status= post-filter. Same item shape as the project ledger
// so the console renders both through one component.
async function listSkillExecutions(
  name: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const skill = await getItem<SkillMetaRow>(skillPk(name), "META");
  if (!skill) return reply(404, { error: "not_found", name });

  const qs = event.queryStringParameters ?? {};
  const limit = Math.min(
    Math.max(parseInt(qs.limit ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const rows = await listExecutions({
    skill_name: name,
    from: qs.from,
    to: qs.to,
    status: qs.status as ExecStatus | undefined,
    limit,
  });
  const items = rows
    .filter((r) => !qs.agent || r.agent_slug === qs.agent)
    .map((r) => ({
      exec_ulid: r.sk.replace(/^EXEC#/, ""),
      project_id: r.project_id,
      agent_slug: r.agent_slug,
      skill_name: r.skill_name,
      skill_version: r.skill_version,
      started_at: r.started_at,
      ended_at: r.ended_at,
      status: r.status,
      execution_surface: r.execution_surface,
      summary: r.summary,
      artifact_ref: r.artifact_ref,
      error: r.error,
      binding_idx: r.binding_idx,
      reason_code: r.reason_code,
      repeat_count: r.repeat_count,
    }));
  return reply(200, { items });
}

// ADR-0008: PATCH /skills/{name} — the single write path for a skill's
// judgment-side config (body / description / version / status / owners /
// cost_class / improvement_agent[_override]). Code-side fields (write-
// scripts, requires[], archetype, deliverable) stay git-owned and are not
// patchable. Same contract as the agent config writes: write-time
// validation (shared/skill-config.ts), then a SKILL#{name}/AUDIT# item
// the weekly digest compiles. Judgment-only skills may also be CREATED via
// POST /skills (ADR-0017); skills that need a write-script / credentials
// still enter via the git scaffold.
async function patchSkill(
  name: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return reply(400, { error: "missing_body" });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const invalid = Object.keys(parsed).filter(
    (k) => !(SKILL_PATCHABLE_FIELDS as readonly string[]).includes(k),
  );
  if (invalid.length > 0) {
    return reply(400, {
      error: "non_patchable_fields",
      detail: `the following fields are git-owned, immutable, or computed and cannot be PATCHed: ${invalid.join(", ")} (write-scripts / requires / archetype / deliverable stay in workforce/skills/{name}/ per ADR-0008)`,
      patchable: [...SKILL_PATCHABLE_FIELDS],
    });
  }
  if (Object.keys(parsed).length === 0) {
    return reply(400, { error: "empty_patch" });
  }

  const existing = await getItem<SkillMetaRow>(skillPk(name), "META");
  if (!existing) return reply(404, { error: "not_found", name });

  // Owners / improvement-agent existence + archived cross-check against
  // live AGENT rows (a retired agent can neither own a skill nor run its
  // improvement loop — M4, PR #304 review).
  const candidateSlugs = new Set<string>();
  if (Array.isArray(parsed.owners)) {
    for (const s of parsed.owners) if (typeof s === "string") candidateSlugs.add(s);
  }
  for (const f of ["improvement_agent", "improvement_agent_override"] as const) {
    if (typeof parsed[f] === "string") candidateSlugs.add(parsed[f] as string);
  }
  const stateMap = new Map<string, "active" | "archived">();
  await Promise.all(
    [...candidateSlugs].map(async (slug) => {
      const row = await getItem<AgentMetaRow>(agentPk(slug), "META");
      if (row) stateMap.set(slug, row.archived ? "archived" : "active");
    }),
  );

  const violations: SkillConfigViolation[] = validateSkillPatch(parsed, {
    agentState: (slug) => stateMap.get(slug),
  });

  // Reverse-R8 retired by adr-0012: binding no longer requires ownership, so
  // shrinking owners[] can never orphan a binding. owners[] is now purely the
  // authorship/Rule-11/improvement set; editing it is independent of bindings.

  if (violations.length > 0) {
    return reply(422, { error: "config_validation_failed", violations });
  }

  const changes = diffChanges(existing as unknown as Record<string, unknown>, parsed);
  if (changes.length === 0) {
    // pr-remediate cycle 1 (finding M1): compute, don't return the bare
    // stored literal — same shape as listSkills/getSkill/createSkill.
    return reply(200, withSkillActivity(toSkillApiView(existing), await computeSkillActivity(name)));
  }

  const updated = await updateOperational<SkillMetaRow>(skillPk(name), "META", parsed);
  await appendSkillAudit(name, actorFromEvent(event), changes);
  return reply(200, withSkillActivity(toSkillApiView(updated), await computeSkillActivity(name)));
}

async function listSkillAuditRoute(
  name: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const pageSize = Math.min(
    Math.max(parseInt(qs.page_size ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const existing = await getItem<SkillMetaRow>(skillPk(name), "META");
  if (!existing) return reply(404, { error: "not_found", name });
  const page = await listSkillAudit(name, pageSize, qs.cursor);
  return reply(200, { items: page.items, next_cursor: page.cursor });
}

// ----- Projects (Epic-010 §10 — Story 6 #95) -----
//
// The projects read API is layered onto agents-api so the SPA doesn't
// fan out to a second base URL. `POST /projects` is intentionally
// absent — new projects come from `workforce/projects/{id}/project.json`
// + a seed step (mirroring Epic-007's "creates via API are deliberately
// not exposed"). The credential vault has its own Lambda (Story 2-C
// #91) to keep this Lambda's IAM scope narrow per R-N3.
//
// Authorisation: `GET` is allowed at the HTTP API layer (Cognito on the
// SPA host gates browser access). The `listExecutions` read-gate from
// Epic-010 §10 (originally "operator OR active member") needed per-request IAM
// brokering that isn't wired into the SPA yet — the operator is the
// only browser consumer today, by hostname convention.

/** API-shaped Project META — flattens the DDB row's PK/SK plumbing. */
interface ProjectApiView {
  project_id: string;
  status: "active" | "archived";
  owner_agent: string;
  created_at: string;
  archived_at?: string;
  /** Most-recent EXEC#* `started_at` on this project's partition.
   *  Undefined when the ledger is empty. */
  last_execution_at?: string;
  /** Human-readable project name (project.json `name`). */
  name?: string;
  /** Standard project attribute: the GitHub repo this project ships work
   *  against. Non-confidential project variable (the PAT is a separate
   *  credential under `wf/projects/{id}/github.token`). Both present or
   *  both absent. Surfaced so the console can render the repo link. */
  github_owner?: string;
  github_repo?: string;
  /** Paths in the target repo that reviewer agents ground their lens
   *  against. Seeded since day one but only surfaced here as of ADR-0029,
   *  which made it editable from the console — a field the operator can set
   *  but not see is worse than one they can do neither with. */
  governance_docs?: string[];
  /** Credential keys the project is expected to hold under
   *  `wf/projects/{id}/{type}`. Names only — the values live in Secrets
   *  Manager and are never returned here. `GET /projects/{id}/credentials`
   *  is the separate route that reports which of them actually exist. */
  credential_types?: string[];
}

/**
 * String lists on a project row reach us in two shapes, and only one of them
 * is an array.
 *
 * `seed-projects.mjs` writes them through the raw AWS CLI, which stores a
 * non-empty string array as `SS`; the DocumentClient in `shared/ddb.ts` is
 * constructed without `unmarshallOptions`, so it hands an `SS` attribute back
 * as a **JS `Set`**. A row last written by `patchMeta` instead carries a plain
 * array. Returned unnormalised, the Set serialises as `{}` over the wire —
 * which the console's `.join('\n')` then throws on — and compares unequal to
 * an array in `diffChanges`, writing an audit row for a patch that changed
 * nothing.
 *
 * Normalising at the read boundary fixes both, and is preferred to setting
 * `unmarshallOptions` globally: that would change every other consumer of
 * `shared/ddb.ts` in the same commit.
 */
function toStringList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Set) return [...value] as string[];
  if (Array.isArray(value)) return value as string[];
  return undefined;
}

/**
 * `GET /projects` and `GET /projects/{id}` carry no API GW authorizer — they
 * are public reads on the CORS gate. `governance_docs` holds file paths inside
 * what may be a private client repo, and `credential_types` names which
 * credential classes a project holds; neither was reachable before ADR-0029.
 *
 * Publishing them would also contradict this change's own sibling reasoning:
 * ADR-0028 keeps knowledge-backup config out of DDB precisely so private repo
 * detail does not land on this route. So the two new fields are returned ONLY
 * to a SigV4-authenticated caller. Nothing else about the view changes, and
 * the anonymous view is byte-identical to the pre-ADR-0029 one.
 *
 * This costs the console nothing: editing project config already requires
 * SigV4, so a session that cannot see these fields could not have written
 * them either.
 */
function isIamAuthenticated(event: APIGatewayProxyEventV2): boolean {
  const ctx = event.requestContext as unknown as {
    authorizer?: { iam?: { userArn?: string } };
  };
  return Boolean(ctx.authorizer?.iam?.userArn);
}

function toProjectApiView(row: ProjectMetaRow, includeConfig = false): ProjectApiView {
  return {
    project_id: row.project_id,
    status: row.status,
    owner_agent: row.owner_agent,
    created_at: row.created_at,
    archived_at: row.archived_at,
    name: row.name,
    github_owner: row.github_owner,
    github_repo: row.github_repo,
    ...(includeConfig
      ? {
          governance_docs: toStringList(row.governance_docs),
          credential_types: toStringList(row.credential_types),
        }
      : {}),
  };
}

async function listProjects(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const includeSelf = qs.include_self === "true";
  const filterStatus = qs.status as "active" | "archived" | undefined;
  const filterOwner = qs.owner;

  // Drain EVERY PROJECT#/META row (scanAllPrefix), not a single
  // Limit-capped scan page. A `scanPrefix` page bounds items EVALUATED,
  // not matched, so on a single table dominated by EXEC#/MSG#/AGENT# rows
  // only the handful of PROJECT#/META rows that happen to land in the
  // first scan window come back — which is exactly how `agent-workforce`
  // vanished from the console on 2026-06-15 while its row sat intact in
  // DDB (FU-PROJ-SCAN). Projects are ≤ a few dozen at C-3 scale.
  const projectRows = await scanAllPrefix<ProjectMetaRow>("PROJECT#", "META");

  // Defence-in-depth: skip rows that don't match the canonical
  // `ProjectMetaRow` shape rather than throwing the whole request.
  // This catches data-integrity regressions from operator-side bootstrap
  // runbooks (the prod bug found in OP-001 verification — a META row
  // missing `project_id` would 500 the entire listProjects call) and
  // emits a structured log + `WfMalformedProjectMeta` metric so the
  // operator sees the gap. The per-route GETs still expose the shape
  // honestly (a single-row GET 404s on a row that the brand validator
  // rejects), so this is *list-route defence*, not a silent papering-over.
  const wellFormed = projectRows.filter((r) =>
    isWellFormedProjectMeta(r) ? true : (emitMalformedRow(r, "project", cw, STAGE), false),
  );
  const filtered = wellFormed
    .filter((r) => includeSelf || !r.project_id.startsWith("self/"))
    .filter((r) => !filterStatus || r.status === filterStatus)
    .filter((r) => !filterOwner || r.owner_agent === filterOwner);

  // Resolve last_execution_at concurrently per row. At v1 page sizes
  // (≤100) this is bounded and cheap; promote to a single GSI query if it
  // becomes hot.
  const includeConfig = isIamAuthenticated(event);
  const items: ProjectApiView[] = await Promise.all(
    filtered.map(async (row) => {
      const view = toProjectApiView(row, includeConfig);
      const lastExec = await getLastExecutionAt(row.project_id);
      if (lastExec !== undefined) view.last_execution_at = lastExec;
      return view;
    }),
  );

  // Fully drained above (scanAllPrefix) — next_cursor retained for
  // response-shape stability, always absent.
  return reply(200, { items, next_cursor: undefined });
}

// ── Talent reply dispatch (Epic-013 Story 3, ADR-0006) ──────────────────
// After the operator's message persists, fire the real-time reply Lambda so
// the addressed talent answers within seconds. Async ("Event") invoke +
// best-effort: a dispatch failure must NOT fail the operator's send — the
// message already landed (W-4: "delivery pending", never a silent drop).
const lambda = new LambdaClient({});
const MESSAGING_REPLY_FUNCTION = process.env.MESSAGING_REPLY_FUNCTION;
// adr-0025: POST /dispatch hands the actual fire to the orchestrator, which
// already holds the Secrets Manager + project-credential privileges the CCR
// fire needs. This API never reads `wf/ccr/*` itself.
const ORCHESTRATOR_FUNCTION = process.env.ORCHESTRATOR_FUNCTION;
// ADR-0034: POST /boards/{id}/posts async-invokes the board reply Lambda
// once per @-mentioned agent. Same async "Event" posture as dispatchReply.
const BOARD_REPLY_FUNCTION = process.env.BOARD_REPLY_FUNCTION;

/** Async-invoke wf-board-reply for one (post, agent). Throws on failure —
 *  the boards module catches, logs and keeps the guest's post (W-4: the
 *  post landed; the missing answer is visible, never silent). */
async function dispatchBoardReply(payload: BoardReplyDispatch): Promise<void> {
  if (!BOARD_REPLY_FUNCTION) throw new Error("board_reply_function_unset");
  await lambda.send(
    new InvokeCommand({
      FunctionName: BOARD_REPLY_FUNCTION,
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify(payload)),
    }),
  );
}

/** Start the reply round for one operator message (workforce/adr-0047):
 *  invoke the first replier; the reply Lambda hands the rest of the round on
 *  one member at a time (`then`), so later speakers read earlier replies.
 *  `trigger_message_id` is the operator message the round answers. */
async function dispatchReply(
  threadId: string,
  repliers: readonly string[],
  triggerMessageId: string,
): Promise<void> {
  const [addressedSlug, ...then] = repliers;
  if (!addressedSlug) return;
  if (!MESSAGING_REPLY_FUNCTION) {
    console.warn(
      JSON.stringify({ event: "messaging_reply_function_unset", thread_id: threadId }),
    );
    return;
  }
  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: MESSAGING_REPLY_FUNCTION,
        InvocationType: "Event",
        Payload: Buffer.from(
          JSON.stringify({
            thread_id: threadId,
            addressed_slug: addressedSlug,
            then,
            trigger_message_id: triggerMessageId,
          }),
        ),
      }),
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "messaging_reply_dispatch_failed",
        thread_id: threadId,
        addressed_slug: addressedSlug,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    cw.send(
      new PutMetricDataCommand({
        Namespace: "Workforce/Messaging",
        MetricData: [
          {
            MetricName: "WfMsgReplyDispatchFailed",
            Value: 1,
            Unit: "Count",
            Dimensions: [{ Name: "Stage", Value: STAGE }],
          },
        ],
      }),
    ).catch(() => {
      /* metric emission is itself best-effort */
    });
  }
}

async function getProjectRoute(
  rawId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const id = asProjectId(rawId);
  const row = await getItem<ProjectMetaRow>(projectPk(id), "META");
  if (!row) return reply(404, { error: "not_found", project_id: rawId });
  const view = toProjectApiView(row, isIamAuthenticated(event));
  const lastExec = await getLastExecutionAt(rawId);
  if (lastExec !== undefined) view.last_execution_at = lastExec;
  return reply(200, view);
}

// Epic-016 Phase 2 — assemble one scope's PerformanceSeries from the two
// roll-up items: LIFECYCLE (reducer-owned, the live funnel) + PR (git-derived,
// published by build-pr-metrics.mjs). LIFECYCLE is the live differentiator: its
// absence means the reducer has not run for this scope yet, so we 404 and let
// the client serve its illustrative fallback (Epic-016 §"Data contract" — a
// missing live roll-up is graceful degradation, not a masked outage). The PR
// item is optional — a scope with lifecycle but no published PR sections serves
// an empty PR block rather than 404ing the whole series.
async function getPerformanceRoute(scope: string): Promise<APIGatewayProxyResultV2> {
  // The ledger read joins the existing fan-out rather than trailing it: it
  // depends on none of the five rows, and /performance is a hot console read
  // (ren, #682 R1).
  const [lifecycleRow, prRow, repoRow, humanTouchRow, idleRow, budget] = await Promise.all([
    getItem<PerfLifecycleRow>(perfPk(scope), "LIFECYCLE"),
    getItem<PerfPrRow>(perfPk(scope), "PR"),
    getItem<PerfRepoRow>(perfPk(scope), "REPO"),
    getItem<PerfHumanTouchRow>(perfPk(scope), "HUMAN-TOUCH"),
    getItem<PerfIdleRow>(perfPk(scope), "IDLE"),
    // Workforce scope only: the W-3 ledger is keyed per agent, and an agent
    // works across projects, so there is no honest way to attribute a fire's
    // cost to one project. A project-scoped budget would invent an
    // attribution the ledger does not carry.
    scope === "workforce" ? readBudgetBlock() : Promise.resolve(undefined),
  ]);
  if (!lifecycleRow) return reply(404, { error: "not_found", scope });
  const series = composeSeries(
    scope,
    new Date().toISOString(),
    lifecycleRow,
    prRow,
    repoRow,
    humanTouchRow,
    idleRow ?? undefined,
    budget,
  );
  return reply(200, series);
}

/**
 * Month-to-date W-3 ledger, rolled up across the roster (#661).
 *
 * Until this existed, the modelled spend the orchestrator writes on every
 * dispatch was readable only by querying DynamoDB by hand — an honest gauge
 * nobody could see, which is half of the failure it was built to end (sana,
 * 2026-09: 「誰も読まない数字は、間違っているのではなく、ただ役に立っていない」).
 *
 * One query over the month's partition rather than a GetItem per agent, and
 * drained: a Limit-capped single page would silently under-report the total
 * once the roster outgrows a page, which is the Limit-vs-Filter class
 * `check-scan-drain` exists to prevent.
 */
async function readBudgetBlock(): Promise<BudgetBlock | undefined> {
  const month = budgetMonthKey();
  const rows: BudgetRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await queryBySkPrefixPaged<BudgetRow>(
      `BUDGET#${month}`,
      "AGENT#",
      PAGE_SIZE_MAX,
      cursor,
    );
    rows.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return summariseBudgetRows(rows, month, W3_BUDGET_CAP_USD);
}

async function listProjectExecutions(
  rawId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const id = asProjectId(rawId);
  const qs = event.queryStringParameters ?? {};
  const limit = Math.min(
    Math.max(parseInt(qs.limit ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  // Project-partition query — single PK, SK begins_with EXEC#. Range
  // filtering on `from`/`to` is post-filter because the EXEC sort key
  // is a ULID, not the raw started_at timestamp.
  const rows = await queryBySkPrefix<ExecutionRow>(projectPk(id), "EXEC#", limit);
  const filtered = rows
    .filter((r) => !qs.status || r.status === qs.status)
    .filter((r) => !qs.agent || r.agent_slug === qs.agent)
    .filter((r) => !qs.skill || r.skill_name === qs.skill)
    .filter((r) => !qs.from || r.started_at >= qs.from)
    .filter((r) => !qs.to || r.started_at <= qs.to)
    .sort((a, b) => b.started_at.localeCompare(a.started_at));
  const items = filtered.map((r) => ({
    exec_ulid: r.sk.replace(/^EXEC#/, ""),
    project_id: r.project_id,
    agent_slug: r.agent_slug,
    skill_name: r.skill_name,
    skill_version: r.skill_version,
    started_at: r.started_at,
    ended_at: r.ended_at,
    status: r.status,
    used_credential_types: r.used_credential_types,
    artifact_ref: r.artifact_ref,
    summary: r.summary,
    error: r.error,
  }));
  return reply(200, { items });
}

// --- Issue #158 PR-β: project credentials LIST + project PATCH ---------
//
// GET /projects/{id}/credentials returns metadata for every registered
// credential type the operator has provisioned under this project's
// Secrets Manager namespace. The response body is intentionally
// metadata-only (matches the secret-leak guard from PR #137 GET) — no
// secret value ever leaves the Lambda even on this read path.
//
// The route is PUBLIC (no AWS_IAM auth) because the fields it surfaces
// (last_changed_at / last_rotated_at / created_date) are operational
// metadata that the SPA project console renders. Tightening to AWS_IAM
// is a future call if even the rotation-cadence signal turns out to be
// sensitive in some context. R-N5 alarm path (CloudWatch) is unchanged.
//
// PATCH /projects/{id} flips `status` between `active` / `archived` and
// renames the display `name` (AWS_IAM auth). This replaces "run the seed
// step" for both operations — the operator archives/renames from the SPA.
// `name` is a pure display attribute decoupled from the immutable
// `project_id` slug (URLs, DDB keys, and Secrets Manager prefixes never
// move on rename); the seed treats `name` as create-only on existing rows
// so a PATCHed name survives re-seeds. Identity fields (`project_id`,
// `owner_agent`, `created_at`) cannot be edited from the API per
// Epic-010 §10 (canonical entity edits go through `workforce/projects/{id}/`).

interface CredentialMetadataView {
  credential_type: string;
  name: string;
  /** secret_arn included so the operator can deep-link to the AWS
   *  console; non-secret in the same sense the credentials-api GET
   *  surfaces it. */
  secret_arn: string;
  last_changed_at?: string;
  last_rotated_at?: string;
  created_date?: string;
}

// --- Project reports (runtime read from the project's own repo) --------
//
// GET /projects/{id}/reports          manifest rows from reports/manifest.json
// GET /projects/{id}/reports/{slug}   one markdown body (text/markdown)
//
// Content lives in the PROJECT'S storage (the repo the project record
// points at), fetched here with the project-scoped github.token secret —
// the browser never sees the token, and the console bundle carries no
// report copy (W-2). Implementation: ./reports.ts.

async function listProjectReportsRoute(rawId: string): Promise<APIGatewayProxyResultV2> {
  const id = asProjectId(rawId);
  const proj = await getProject(id);
  if (!proj) return reply(404, { error: "not_found", project_id: rawId });
  const items = await listProjectReports(proj);
  return reply(200, { items });
}

async function getProjectReportRoute(rawId: string, slug: string): Promise<APIGatewayProxyResultV2> {
  const id = asProjectId(rawId);
  const proj = await getProject(id);
  if (!proj) return reply(404, { error: "not_found", project_id: rawId });
  const body = await getProjectReportBody(proj, slug);
  if (body === null) return reply(404, { error: "not_found", project_id: rawId, slug });
  return {
    statusCode: 200,
    headers: { "content-type": "text/markdown; charset=utf-8" },
    body,
  };
}

async function listProjectCredentials(rawId: string): Promise<APIGatewayProxyResultV2> {
  const id = asProjectId(rawId);
  // Confirm the project exists so a missing project 404s instead of
  // returning an empty list (which would look like "registered but
  // nothing provisioned").
  const proj = await getProject(id);
  if (!proj) return reply(404, { error: "not_found", project_id: rawId });

  // Enumerate from the canonical CREDENTIAL_TYPES registry; for each
  // type try DescribeSecret on the project-scoped path. Missing keys
  // are omitted from the response (the SPA renders them as "not yet
  // provisioned" affordances). Concurrency-bounded by the small N
  // (today: 4 types); a future > 20 would want batching.
  const results = await Promise.all(
    [...CREDENTIAL_TYPES].sort().map(async (type): Promise<CredentialMetadataView | undefined> => {
      const name = `wf/projects/${id}/${type}`;
      try {
        const res = await sm.send(new DescribeSecretCommand({ SecretId: name }));
        return {
          credential_type: type,
          name,
          secret_arn: res.ARN ?? "",
          last_changed_at: res.LastChangedDate?.toISOString(),
          last_rotated_at: res.LastRotatedDate?.toISOString(),
          created_date: res.CreatedDate?.toISOString(),
        };
      } catch (err) {
        if (err instanceof SmResourceNotFoundException) return undefined;
        // Re-throw on any other error so it bubbles to the outer
        // handler's 500 (W-4 fail-loud). A throttle / access-denied
        // would be silently swallowed as "no metadata" without this.
        throw err;
      }
    }),
  );

  const items = results.filter((v): v is CredentialMetadataView => v !== undefined);
  return reply(200, { items });
}

// ADR-0029 widened this allowlist. It was `["status", "name"]` — Epic-010 §10
// deliberately kept the write surface minimal, and everything descriptive was
// edited in `workforce/projects/{id}/project.json` + `seed-projects.mjs`.
// That made the console a read-only window onto config the operator could only
// change through a PR round-trip. The fields below are now patchable; the
// no-longer-patchable set is empty, so the 400 no longer points at the seed.
//
// `project_id`, `created_at` and `archived_at` remain unpatchable BY DESIGN
// and are not merely omitted: the id keys the DDB partition, the URL and the
// Secrets Manager prefix, and the two timestamps are facts about what happened
// rather than settings. `status` still routes through archive/unarchive so the
// `archived_at` set/clear pair stays in one place.
const PATCHABLE_PROJECT_FIELDS = [
  "status",
  "name",
  "owner_agent",
  "github",
  "governance_docs",
  "credential_types",
] as const;
type PatchableProjectField = (typeof PATCHABLE_PROJECT_FIELDS)[number];

// Mirrors workforce/scripts/schemas/project.schema.json. The schema governs
// the seed's input; these govern the API's. They must agree — a value the
// console accepts but the schema rejects would fail CI the next time anyone
// wrote the same project out to `project.json`.
const PROJECT_AGENT_SLUG = /^[a-z]+$/;
const PROJECT_GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const PROJECT_GITHUB_REPO = /^[A-Za-z0-9._-]+$/;
const PROJECT_GOVERNANCE_DOC = /^[A-Za-z0-9._/-]+$/;
const PROJECT_CREDENTIAL_KEY = /^([a-z_]+\.[a-z_]+)(@[a-z][a-z0-9_-]*)?$/;
const PROJECT_LIST_MAX = 8;

/** A string[] that is unique, bounded, and matches `item` elementwise. */
function validateStringList(
  value: unknown,
  field: string,
  item: RegExp,
  maxItems = PROJECT_LIST_MAX,
  maxLength = 200,
): string | undefined {
  if (!Array.isArray(value)) return `${field} must be an array of strings`;
  if (value.length > maxItems) return `${field} accepts at most ${maxItems} entries (got ${value.length})`;
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > maxLength) {
      return `${field} entries must be 1..${maxLength} char strings (got ${JSON.stringify(entry)})`;
    }
    if (!item.test(entry)) {
      return `${field} entry ${JSON.stringify(entry)} does not match ${item}`;
    }
  }
  if (new Set(value).size !== value.length) return `${field} entries must be unique`;
  return undefined;
}

/**
 * PATCH /projects/{id} — the operator's write path for project config
 * (ADR-0029). SigV4-gated by API Gateway; the console is the only caller.
 *
 * Every accepted field is validated here against the same constraints
 * `project.schema.json` puts on the seed, and the whole patch is validated
 * BEFORE anything is written, so a request that fails on its third field does
 * not leave the first two applied. The mutation then appends one `AUDIT#` row
 * carrying the field-level diff — the replacement for the git history that
 * editing `project.json` used to provide, and the reason widening the surface
 * does not lose accountability.
 */
async function patchProject(
  rawId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const body = event.body;
  if (!body) return reply(400, { error: "missing_body" });

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const invalid: string[] = [];
  const patch: Partial<Record<PatchableProjectField, unknown>> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if ((PATCHABLE_PROJECT_FIELDS as readonly string[]).includes(k)) {
      patch[k as PatchableProjectField] = v;
    } else {
      invalid.push(k);
    }
  }
  if (invalid.length > 0) {
    return reply(400, {
      error: "non_patchable_fields",
      detail: `the following fields cannot be PATCHed: ${invalid.join(", ")}. project_id keys the DDB partition, the URL and the Secrets Manager prefix; created_at / archived_at are facts, not settings.`,
      patchable: [...PATCHABLE_PROJECT_FIELDS],
    });
  }
  if (Object.keys(patch).length === 0) {
    return reply(400, { error: "empty_patch" });
  }

  const id = asProjectId(rawId);
  const existing = await getProject(id);
  if (!existing) return reply(404, { error: "not_found", project_id: rawId });

  // ── Validate the WHOLE patch before writing any of it ──────────────
  const meta: Parameters<typeof patchProjectMeta>[1] = {};

  if ("name" in patch) {
    const nextName = patch.name;
    if (typeof nextName !== "string" || nextName.trim().length === 0 || nextName.trim().length > 80) {
      return reply(400, {
        error: "invalid_name",
        detail: `name must be a 1..80 char string after trim (got ${JSON.stringify(nextName)})`,
      });
    }
  }

  if ("status" in patch && patch.status !== "archived" && patch.status !== "active") {
    return reply(400, {
      error: "invalid_status",
      detail: `status must be 'active' or 'archived' (got ${JSON.stringify(patch.status)})`,
    });
  }

  if ("owner_agent" in patch) {
    const next = patch.owner_agent;
    if (typeof next !== "string" || (next !== "_operator" && !PROJECT_AGENT_SLUG.test(next))) {
      return reply(400, {
        error: "invalid_owner_agent",
        detail: `owner_agent must be '_operator' or an agent slug matching ${PROJECT_AGENT_SLUG} (got ${JSON.stringify(next)})`,
      });
    }
    // An owner pointing at an agent that does not exist is the failure this
    // check exists for: the console offers a picker, but the API is the
    // boundary, and a dangling owner silently breaks every "who owns this"
    // read downstream.
    if (next !== "_operator") {
      const agent = await getItem<AgentMetaRow>(agentPk(next), "META");
      if (!agent) {
        return reply(400, {
          error: "unknown_owner_agent",
          detail: `no agent "${next}" exists; owner_agent must name a registered agent or '_operator'`,
        });
      }
    }
    meta.owner_agent = next as ProjectMetaRow["owner_agent"];
  }

  if ("github" in patch) {
    const next = patch.github;
    // `null` clears the pair — a project may stop shipping against a repo.
    if (next === null) {
      meta.github_owner = undefined;
      meta.github_repo = undefined;
    } else if (typeof next !== "object" || Array.isArray(next)) {
      return reply(400, {
        error: "invalid_github",
        detail: `github must be an object {owner, repo} or null to clear it (got ${JSON.stringify(next)})`,
      });
    } else {
      const { owner, repo, ...rest } = next as Record<string, unknown>;
      if (Object.keys(rest).length > 0) {
        return reply(400, {
          error: "invalid_github",
          detail: `github accepts only {owner, repo} (unexpected: ${Object.keys(rest).join(", ")})`,
        });
      }
      // Both or neither — a half-set repo is not a state any reader handles.
      if (typeof owner !== "string" || !PROJECT_GITHUB_OWNER.test(owner) || owner.length > 39) {
        return reply(400, {
          error: "invalid_github",
          detail: `github.owner must match ${PROJECT_GITHUB_OWNER} and be at most 39 chars (got ${JSON.stringify(owner)})`,
        });
      }
      if (typeof repo !== "string" || !PROJECT_GITHUB_REPO.test(repo) || repo.length > 100) {
        return reply(400, {
          error: "invalid_github",
          detail: `github.repo must match ${PROJECT_GITHUB_REPO} and be at most 100 chars (got ${JSON.stringify(repo)})`,
        });
      }
      meta.github_owner = owner;
      meta.github_repo = repo;
    }
  }

  if ("governance_docs" in patch) {
    const problem = validateStringList(patch.governance_docs, "governance_docs", PROJECT_GOVERNANCE_DOC);
    if (problem) return reply(400, { error: "invalid_governance_docs", detail: problem });
    meta.governance_docs = patch.governance_docs as string[];
  }

  if ("credential_types" in patch) {
    const problem = validateStringList(patch.credential_types, "credential_types", PROJECT_CREDENTIAL_KEY);
    if (problem) return reply(400, { error: "invalid_credential_types", detail: problem });
    // Beyond the shape: every base type must be one the injector knows, or
    // the orchestrator will fail to resolve it at fire time — a runtime
    // failure the operator would only see in a cadence's logs.
    const unknown = (patch.credential_types as string[]).filter(
      (key) => !(CREDENTIAL_TYPES as ReadonlySet<string>).has(key.split("@")[0] ?? key),
    );
    if (unknown.length > 0) {
      return reply(400, {
        error: "unknown_credential_types",
        detail: `not in the credential-type registry: ${unknown.join(", ")}. Known: ${[...CREDENTIAL_TYPES].sort().join(", ")}`,
      });
    }
    meta.credential_types = patch.credential_types as string[];
  }

  // ── Apply ──────────────────────────────────────────────────────────
  // The diff is taken against the pre-mutation row, over the flattened
  // attribute names actually stored, so an audit line reads the same whether
  // the field arrived as `github` or as `github_owner`/`github_repo`.
  // Normalised for the same reason toProjectApiView is: an un-normalised Set
  // never deep-equals the array the patch carries, so every patch would look
  // like a change and write a spurious audit row.
  const before: Record<string, unknown> = {
    ...existing,
    governance_docs: toStringList(existing.governance_docs),
    credential_types: toStringList(existing.credential_types),
  };
  const after: Record<string, unknown> = {};

  if (Object.keys(meta).length > 0) {
    await patchProjectMeta(id, meta);
    for (const [k, v] of Object.entries(meta)) after[k] = v ?? null;
  }

  if ("name" in patch) {
    await renameProject(id, patch.name as string);
    after.name = (patch.name as string).trim();
  }

  if ("status" in patch) {
    if (patch.status === "archived") {
      // No-op if already archived — preserves the original `archived_at`.
      if (existing.status === "active") await archiveProject(id);
    } else {
      // unarchive() is itself idempotent on already-active rows.
      await unarchiveProject(id);
    }
    after.status = patch.status;
  }

  const changes = diffChanges(before, after);
  if (changes.length > 0) {
    await appendProjectAudit(id, actorFromEvent(event), changes);
  }

  const updated = await getProject(id);
  // The PATCH route is AWS_IAM by definition, so the config fields are
  // always included here — the editor must see what it just saved.
  return reply(200, updated ? toProjectApiView(updated, true) : { error: "vanished" });
}

// Epic-010 ROADMAP §Status-transition criterion 3 (C3): the agent
// profile page must read execution history from the EXEC row family
// (`PROJECT#{id}/EXEC#{ulid}`) via the GSI1 `AGENT#{slug}` partition
// rather than from the legacy `AGENT#{slug}/RUN#{ulid}` +
// `AGENT#{slug}/DELIV#{ulid}` rows. This route is the read path.
//
// Uses `listExecutions({agent_slug})` which queries GSI1 directly —
// one round-trip per agent regardless of how many projects they've
// worked in. Range push-down via `from`/`to` is supported but unused
// by the SPA's "recent 20" use case today.
//
// The route is PUBLIC (no AWS_IAM auth) — the EXEC row fields surfaced
// here (skill / status / started_at / ended_at / artifact_ref uri-shape)
// are operational metadata, no more sensitive than the public projects
// read API on this same Lambda. The Cognito-on-hostname gate
// in front of the SPA is the operator-vs-anonymous boundary.
//
// NB: this route does NOT yet surface `notion_page_url` / `pr_url` —
// those fields live on the legacy DELIV row family and weren't
// promoted to EXEC by Story 1-B's dual-write. A separate follow-up
// (FU-NEW-G filed alongside this PR) extends the runner to write
// those onto EXEC. Until then the SPA renders the artifact_ref URI
// in place of the deeplink — documented regression.
async function listAgentExecutions(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const limit = Math.min(
    Math.max(parseInt(qs.limit ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const status = qs.status as "ok" | "throw" | "skipped" | "failed_artefact_redaction" | "dispatched" | undefined;
  const rows = await listExecutions({
    agent_slug: slug,
    from: qs.from,
    to: qs.to,
    status,
    limit,
  });
  // Newest-first matches the SPA's render order + the project-executions
  // route (PR #140 / agents-api precedent). ULID sort keys encode time,
  // but the canonical "when did this run start" is the `started_at`
  // attribute — sort on that.
  rows.sort((a, b) => b.started_at.localeCompare(a.started_at));
  const items = rows.slice(0, limit).map((r) => ({
    exec_ulid: r.sk.replace(/^EXEC#/, ""),
    project_id: r.project_id,
    agent_slug: r.agent_slug,
    skill_name: r.skill_name,
    skill_version: r.skill_version,
    started_at: r.started_at,
    ended_at: r.ended_at,
    status: r.status,
    used_credential_types: r.used_credential_types,
    artifact_ref: r.artifact_ref,
    summary: r.summary,
    error: r.error,
  }));
  return reply(200, { items });
}

/**
 * Epic-012 Story 1 — `GET /agents/{slug}/recall?q=&k=`.
 *
 * Inspection surface over the SAME `recall()` code path the agent-runner
 * uses to ground a run. Lets the operator (and a future chat UI) see what an
 * agent would retrieve for a query. `q` is required (semantic recall);
 * optional `k`, `project`, `skill`, `from`, `to`, `status` narrow the set.
 *
 * Caller-scoped to `{slug}` (an agent recalls its own history; Epic-012 Q2).
 * Caller-scoping is enforced inside `recall()` itself.
 */
async function getAgentRecall(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const query = (qs.q ?? "").trim();
  if (!query) return reply(400, { error: "missing_query", detail: "q= is required" });
  const k = Math.min(
    Math.max(parseInt(qs.k ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const status = qs.status as ExecutionRow["status"] | undefined;
  const results: RecallResult[] = await recall({
    caller_agent_slug: slug,
    query,
    k,
    embedding_project_id: qs.project ? asProjectId(qs.project) : undefined,
    project: qs.project ? asProjectId(qs.project) : undefined,
    skill: qs.skill,
    from: qs.from,
    to: qs.to,
    status,
  });
  const items = results.map(({ row, score }) => ({
    exec_ulid: row.sk.replace(/^EXEC#/, ""),
    project_id: row.project_id,
    agent_slug: row.agent_slug,
    skill_name: row.skill_name,
    skill_version: row.skill_version,
    started_at: row.started_at,
    ended_at: row.ended_at,
    status: row.status,
    artifact_ref: row.artifact_ref,
    summary: row.summary,
    error: row.error,
    score,
  }));
  return reply(200, { items });
}

/**
 * Most-recent EXEC#* `started_at` for a project, or undefined when the
 * ledger is empty. Surfaces "last activity" at the index level without
 * a second round-trip per row at the client.
 *
 * Implementation: one DDB query over the project partition, then a
 * linear scan for the max `started_at`. EXEC sort keys are ULIDs which
 * encode ms-precision time, but the canonical "when did this run start"
 * lives in `started_at` on the row — so use that for cross-page sorting
 * and tie-breaking.
 */
async function getLastExecutionAt(rawId: string): Promise<string | undefined> {
  const id = asProjectId(rawId);
  const rows = await queryBySkPrefix<ExecutionRow>(projectPk(id), "EXEC#", 100);
  let latest: string | undefined;
  for (const r of rows) {
    if (latest === undefined || r.started_at > latest) latest = r.started_at;
  }
  return latest;
}

// ----- Feed (Epic-011 Story 5 — #132) -----
//
// Four endpoints layered onto wf-agents-api:
//   GET   /feed                 reverse-chrono across all agents
//   GET   /feed/{post_id}       one post + full body (S3 hydrated when
//                               the body exceeds the inline `body_preview`)
//   GET   /agents/{slug}/posts  per-agent stream — same shape as /feed
//                               but partition-scoped
//   PATCH /feed/{post_id}       operator-only hide; requires AWS_IAM at
//                               API GW. Body is `{visibility: "hidden",
//                               reason: string}`; empty `reason` → 400.
//
// Auth posture (per Dario B3 closure on PR #123 + Epic-010 §10 pattern):
//   - GET endpoints: public on a CORS gate that admits only the
//     `workforce.kohuehara.xyz` origin. The CORS allowlist is enforced at
//     API GW (CorsConfiguration.AllowOrigins, set in the SAM template).
//   - PATCH /feed/{post_id}: AWS_IAM authorizer (operator's `aws-vault`
//     credentials). Signature validation happens at API GW before the
//     Lambda is invoked, so the handler can assume an authenticated
//     principal when this route fires.
//
// Pagination cursor: opaque base64url-encoded DDB LastEvaluatedKey. Same
// shape as `scanPrefix` / projects routes — see shared/ddb.ts.
//
// Hide-helper sequencing (per task brief): the PATCH route calls
// `hidePost(...)` from shared/post.ts. That helper is a stub in this PR
// (throws `hide_helper_not_wired`) — Story 4 (#131) fills it in. The
// rejection test below locks the stub so the route does not silently
// no-op after Story 4 lands a different signature.

function parsePostKindFilter(qs: Record<string, string | undefined>): PostKind | undefined {
  if (!qs.kind) return undefined;
  return POST_KINDS.includes(qs.kind as PostKind) ? (qs.kind as PostKind) : undefined;
}

function parsePageSize(qs: Record<string, string | undefined>): number {
  return Math.min(
    Math.max(parseInt(qs.page_size ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
}

async function listFeedRoute(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const page = await listFeed({
    cursor: qs.cursor,
    pageSize: parsePageSize(qs),
    kind: parsePostKindFilter(qs),
    agentSlug: qs.agent_slug,
    from: qs.from,
    to: qs.to,
    includeHidden: qs.include_hidden === "true",
  });
  return reply(200, {
    // Full body, not a 320-char preview — the feed renders the whole post
    // (PostCard owns the client-side "read more" collapse). Hydrations fan
    // out in parallel; short posts skip S3 (see resolveFeedBody).
    posts: await Promise.all(page.items.map(toFeedPostListView)),
    cursor: page.cursor,
  });
}

async function listAgentPostsRoute(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const page = await listAgentPosts({
    agentSlug: slug,
    cursor: qs.cursor,
    pageSize: parsePageSize(qs),
    kind: parsePostKindFilter(qs),
    from: qs.from,
    to: qs.to,
    includeHidden: qs.include_hidden === "true",
  });
  return reply(200, {
    posts: await Promise.all(page.items.map(toFeedPostListView)),
    cursor: page.cursor,
  });
}

async function getFeedPostRoute(
  postId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  // `GET /feed/{post_id}` doesn't carry agent_slug in the URL — the SPA
  // hydrates from the list response which already knows the slug, so the
  // detail endpoint accepts it as a query string. (Alternative shapes
  // considered: a global GSI on `gsi4pk=POST#{ulid}` — rejected as a
  // second index for a low-frequency access pattern; a `/agents/{slug}
  // /posts/{post_id}` mirror — rejected as a duplicate of the list shape
  // for a detail view. The query-string slug keeps the URL flat and
  // matches Epic-011 §6's "/feed/{post_id}" canonical surface.)
  const qs = event.queryStringParameters ?? {};
  const slug = qs.agent_slug;
  if (!slug) {
    return reply(400, {
      error: "missing_agent_slug",
      detail: "GET /feed/{post_id} requires ?agent_slug= because POST rows are partitioned by AGENT#",
    });
  }
  const row = await getPost(slug, postId);
  if (!row) return reply(404, { error: "not_found", post_id: postId, agent_slug: slug });
  // Hidden-post handling on detail: surface the row but include the
  // visibility badge so the operator UI knows. The default list endpoints
  // already filter hidden out — the detail path preserves the audit trail
  // (Epic-011 Story 4 / #131 hide primitive is non-destructive).
  const view = toFeedPostApiView(row);
  let body: string;
  // Skip the S3 round-trip when the entire body fit into body_preview
  // (< BODY_PREVIEW_MAX_CHARS, per data-model.md). Most posts at 280–600
  // chars do NOT fit, so the round-trip is the common case; cheap-path the
  // rest. Detail stays fail-loud on S3 error (unlike the best-effort list
  // path) — a detail request is about this one post.
  if (row.body_preview.length < BODY_PREVIEW_MAX_CHARS) {
    body = row.body_preview;
  } else {
    body = await fetchPostBody(row.body_ref);
  }
  const detail: FeedPostDetailView = { ...view, body };
  return reply(200, detail);
}

// --- Talent messaging (Epic-013 Story 1, #248) --------------------------

/** Parse the `?filter=` query param for the inbox. Unknown values are
 *  ignored (no filter), matching the lenient posture of the feed filters. */
function parseThreadFilter(qs: Record<string, string | undefined>): ThreadFilter | undefined {
  if (qs.filter === "unread" || qs.filter === "starred") return qs.filter;
  return undefined;
}

/**
 * GET /threads — the operator's inbox, reverse-chronological. Single GSI4
 * partition query (`INBOX#operator`). Reads only the operator's inbox in
 * v1 (operator↔talent); a per-talent inbox view is a Story 2+ concern.
 */
async function listThreadsRoute(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const page = await listInbox({
    slug: MESSAGING_OPERATOR_ID,
    cursor: qs.cursor,
    pageSize: parsePageSize(qs),
    filter: parseThreadFilter(qs),
  });
  return reply(200, {
    threads: page.items.map(toThreadSummaryView),
    cursor: page.cursor,
  });
}

/**
 * GET /threads/{id} — one thread with one page of messages (Epic-024):
 * the newest `?page_size=` (default 50) in chronological order, or the
 * older page at `?cursor=`; `older_cursor` in the response resumes the
 * walk toward the start of the thread. Bodies are resolved (inline
 * preview or S3 hydration). 404 when the thread has no META row.
 */
async function getThreadRoute(
  threadId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const detail = await getThreadDetail(threadId, {
    pageSize: qs.page_size !== undefined ? parsePageSize(qs) : THREAD_MESSAGES_PAGE_DEFAULT,
    cursor: qs.cursor,
  });
  if (!detail) return reply(404, { error: "not_found", thread_id: threadId });
  return reply(200, detail);
}

/** Parse a JSON request body, or return undefined for the 400 path. */
function parseJsonBody(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * POST /threads — operator starts a thread. Body:
 *   { participants: string[], body: string, group_label?: string }
 * Auth: AWS_IAM (SigV4) at the gateway (decision D3); the author is always
 * the operator in v1.
 */
async function createThreadRoute(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const body = parseJsonBody(event.body);
  if (!body) return reply(400, { error: "invalid_json" });
  const participants = body.participants;
  const messageBody = body.body;
  if (!Array.isArray(participants) || participants.length === 0 || !participants.every((p) => typeof p === "string")) {
    return reply(400, { error: "invalid_participants" });
  }
  if (typeof messageBody !== "string") return reply(400, { error: "invalid_body" });
  try {
    const out = await createThread({
      participants: participants as string[],
      body: messageBody,
      from: MESSAGING_OPERATOR_ID,
      ...(typeof body.group_label === "string" ? { group_label: body.group_label } : {}),
    });
    await dispatchReply(out.thread_id, pickRepliers(participants as string[], messageBody), out.message_id);
    return reply(201, { thread_id: out.thread_id });
  } catch (err) {
    return reply(400, { error: "create_failed", detail: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * POST /threads/{id}/messages — operator appends a message. Body:
 *   { body: string }
 * Then starts the reply round (pickRepliers — every group member, or the
 * @-addressed ones; workforce/adr-0047).
 */
async function sendMessageRoute(
  threadId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const body = parseJsonBody(event.body);
  if (!body) return reply(400, { error: "invalid_json" });
  if (typeof body.body !== "string") return reply(400, { error: "invalid_body" });
  try {
    const out = await sendMessage({ thread_id: threadId, from: MESSAGING_OPERATOR_ID, body: body.body });
    const meta = await getThreadMeta(threadId);
    if (meta) await dispatchReply(threadId, pickRepliers(meta.participants, body.body), out.message_id);
    return reply(201, out);
  } catch (err) {
    return reply(400, { error: "send_failed", detail: err instanceof Error ? err.message : String(err) });
  }
}

/** POST /threads/{id}/read — clear the operator's unread on this thread. */
async function markReadRoute(threadId: string): Promise<APIGatewayProxyResultV2> {
  await markThreadRead(threadId, MESSAGING_OPERATOR_ID);
  return reply(200, { ok: true });
}

/** POST /threads/{id}/star — toggle/set the operator star. Body: { starred: boolean }. */
async function setStarRoute(
  threadId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const body = parseJsonBody(event.body);
  if (!body || typeof body.starred !== "boolean") return reply(400, { error: "invalid_starred" });
  await setThreadStar(threadId, body.starred);
  return reply(200, { ok: true, starred: body.starred });
}

/**
 * POST /feed — the runner's authenticated write path. Validates the
 * bearer token, then writes the body+row via createPost() (which runs
 * the server-side W-1 editorial guards). Body shape:
 *   { agent_slug, kind, body, references?, skill_version? }
 */
async function createFeedPostRoute(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const authed = await validateFeedWriteBearer(event);
  if (!authed) return reply(401, { error: "unauthorized", detail: "POST /feed requires a valid feed-write bearer token." });

  if (!event.body) return reply(400, { error: "missing_body" });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const agent_slug = parsed.agent_slug;
  const kind = parsed.kind;
  const body = parsed.body;
  if (typeof agent_slug !== "string" || agent_slug.length === 0) {
    return reply(400, { error: "missing_agent_slug" });
  }
  if (typeof kind !== "string") {
    return reply(400, { error: "missing_kind" });
  }
  if (typeof body !== "string") {
    return reply(400, { error: "missing_body_text" });
  }
  const references = Array.isArray(parsed.references)
    ? parsed.references.filter((r): r is string => typeof r === "string")
    : [];
  const skill_version = typeof parsed.skill_version === "string" ? parsed.skill_version : undefined;

  try {
    const row = await createPost({ agent_slug, kind, body, references, skill_version });
    return reply(201, {
      post_id: row.sk.replace(/^POST#/, ""),
      agent_slug: row.agent_slug,
      posted_at: row.posted_at,
      kind: row.kind,
    });
  } catch (err) {
    // createPost throws on the W-1 editorial guards (empty_body,
    // body_over_hard_cap, invalid_kind, llm_artefact_in_head,
    // too_many_references). Map those to 422 so the caller can
    // distinguish "your content failed validation" from a 500.
    const msg = err instanceof Error ? err.message : String(err);
    // `operator_slug_reserved` / `directive_requires_operator` are the
    // agent-side half of the operator boundary: a bearer-token caller
    // trying to author as the human. A caller mistake → 422, not a 500.
    const validationFailure = /createPost: (empty_body|body_over_hard_cap|invalid_kind|llm_artefact_in_head|too_many_references|operator_slug_reserved|directive_requires_operator)/.test(msg);
    if (validationFailure) {
      return reply(422, { error: "post_rejected", detail: msg.replace(/^createPost: /, "") });
    }
    throw err; // genuine error → outer 500
  }
}

/**
 * POST /feed/operator — the operator's own feed write (the console
 * composer). AWS_IAM-gated at API Gateway, so by the time the handler
 * runs the caller is already the operator: there is no body-supplied
 * author, and `agent_slug` is pinned to `FEED_OPERATOR_ID` here rather
 * than trusted from the request.
 *
 * Body shape: `{ body, kind?, references? }`. `kind` defaults to
 * `"directive"` — the standing-instruction shape the agent-runner injects
 * into every fire (composition layer 2.5); the operator may also post any
 * of the four agent kinds when the intent is commentary, not instruction.
 */
async function createOperatorPostRoute(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  if (!event.body) return reply(400, { error: "missing_body" });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const body = parsed.body;
  if (typeof body !== "string") return reply(400, { error: "missing_body_text" });
  const kind = typeof parsed.kind === "string" ? parsed.kind : "directive";
  const references = Array.isArray(parsed.references)
    ? parsed.references.filter((r): r is string => typeof r === "string")
    : [];

  try {
    const row = await createPost({
      agent_slug: FEED_OPERATOR_ID,
      author_type: "operator",
      kind,
      body,
      references,
      skill_version: "operator-composer",
    });
    return reply(201, {
      post_id: row.sk.replace(/^POST#/, ""),
      agent_slug: row.agent_slug,
      posted_at: row.posted_at,
      kind: row.kind,
      author_type: "operator",
    });
  } catch (err) {
    // Same W-1 mapping as POST /feed, minus the artefact guard (skipped
    // for human authors in createPost) and plus the operator/agent
    // boundary errors, which are caller mistakes, not 500s.
    const msg = err instanceof Error ? err.message : String(err);
    const validationFailure =
      /createPost: (empty_body|body_over_hard_cap|invalid_kind|too_many_references|operator_slug_mismatch|directive_requires_operator)/.test(
        msg,
      );
    if (validationFailure) {
      return reply(422, { error: "post_rejected", detail: msg.replace(/^createPost: /, "") });
    }
    throw err;
  }
}

/**
 * Validate the `Authorization: Bearer <token>` header against the
 * feed-write secret. Constant-time compare. Caches the secret value for
 * the Lambda's warm lifetime (rotation requires a cold start, acceptable
 * for a capability token). Returns false on any miss (missing header,
 * wrong scheme, mismatch, secret unavailable).
 */
async function validateFeedWriteBearer(event: APIGatewayProxyEventV2): Promise<boolean> {
  const headers = event.headers ?? {};
  const raw = headers.authorization ?? headers.Authorization;
  if (!raw || !raw.startsWith("Bearer ")) return false;
  const presented = raw.slice("Bearer ".length).trim();
  if (presented.length === 0) return false;

  let expected = _feedWriteTokenCache;
  if (!expected) {
    try {
      const out = await sm.send(new GetSecretValueCommand({ SecretId: FEED_WRITE_TOKEN_SECRET }));
      if (!out.SecretString) return false;
      const v = JSON.parse(out.SecretString) as { token?: unknown };
      if (typeof v.token !== "string" || v.token.length === 0) return false;
      expected = v.token;
      _feedWriteTokenCache = expected;
    } catch {
      return false;
    }
  }

  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function patchFeedPostRoute(
  postId: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  // AWS_IAM signature validation happens at API GW (Auth.Authorizer:
  // AWS_IAM in the SAM template). If the request reaches this handler,
  // the signature is valid; the principal is in `requestContext.authorizer.iam`.
  const qs = event.queryStringParameters ?? {};
  const slug = qs.agent_slug;
  if (!slug) {
    return reply(400, {
      error: "missing_agent_slug",
      detail: "PATCH /feed/{post_id} requires ?agent_slug= because POST rows are partitioned by AGENT#",
    });
  }

  if (!event.body) return reply(400, { error: "missing_body" });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  // v1 only supports `visibility=hidden` as the patch payload. Any other
  // shape is rejected to keep the audit trail simple.
  if (parsed.visibility !== "hidden") {
    return reply(400, {
      error: "unsupported_visibility",
      detail: "PATCH /feed/{post_id} v1 only supports visibility=\"hidden\".",
    });
  }

  const reason = parsed.reason;
  if (typeof reason !== "string" || reason.trim() === "") {
    return reply(400, {
      error: "missing_reason",
      detail: "PATCH /feed/{post_id} requires a non-empty `reason` field — it is stored on the audit EXEC row.",
    });
  }

  // Resolve the operator principal. API GW's IAM authorizer puts the
  // signing identity under requestContext.authorizer.iam — we surface
  // the user ARN's tail as the operator slug for the audit row. Anything
  // missing means the AWS_IAM gate let an unauthenticated request
  // through, which is a misconfig — fall back to `_operator` rather than
  // throwing (W-4 is preserved by the hide_helper_not_wired throw below).
  type IamCtx = { userArn?: string; userId?: string };
  const iamRaw = (event.requestContext as unknown as { authorizer?: { iam?: IamCtx } }).authorizer?.iam;
  const operator = iamRaw?.userArn
    ? iamRaw.userArn.split("/").pop() ?? "_operator"
    : "_operator";

  // Story 4 (#131) wired the real implementation. The helper writes the
  // audit EXEC row to PROJECT#self/{operator} BEFORE flipping visibility
  // (W-2 ordering). If anything fails, the outer try/catch returns 500.
  await hidePost({
    agent_slug: slug,
    post_id: postId,
    reason: reason.trim(),
    operator,
  });

  return reply(200, { post_id: postId, agent_slug: slug, visibility: "hidden" });
}

// --- Phase 7 PR5: Engagements API ----------------------------------------
//
// Business-shape over the existing PROJECT#{id}/EXEC#* ledger:
//
//   GET  /agents/{slug}/portfolio?project_id=X   list past engagement records
//                                                  filtered to the calling
//                                                  client's project. Each item
//                                                  is one completed engagement
//                                                  (= one EXEC row in the
//                                                  business-vocabulary view).
//
//   POST /agents/{slug}/engagements              register a new engagement
//                                                  record from a client-side
//                                                  (RepoA) execution. Bearer-
//                                                  token auth. The body's
//                                                  project_id determines the
//                                                  PROJECT#{id}/EXEC#* row
//                                                  partition.
//
// Per the R-N1 amendment (governance.md §4 R-N1 exception (b)):
// client-side execution is best-effort on audit, cost tracking, and
// persona stability — silent loss is an accepted failure mode at single-
// operator scale (C-3). The shape here matches that posture: a single
// shared bearer token, client-supplied project_id, and — since 2026-06-08 —
// no project-membership gate at all (the concept was removed 2026-07-03 —
// every registered agent participates in every project).

interface EngagementView {
  engagement_id: string;
  agent_slug: string;
  project_id: string;
  skill_name: string;
  skill_version: string;
  started_at: string;
  ended_at: string;
  status: ExecStatus;
  /**
   * L2-2: where the LLM call ran. Defaults to `lambda` on legacy rows
   * (pre-L2-2 EXEC rows have no attribute; we surface `lambda` as the
   * canonical default per the data-model amendment). Lets clients
   * (and the portfolio UI) tell Lambda-side and client-side engagements
   * apart for attribution / analytics.
   */
  execution_surface: ExecutionSurface;
  summary: string;
  artifact?: ArtifactRef;
  error?: string;
  binding_idx?: number;
  reason_code?: ReasonCode;
  repeat_count?: number;
}

function toEngagementView(row: ExecutionRow): EngagementView {
  return {
    engagement_id: row.sk.replace(/^EXEC#/, ""),
    agent_slug: row.agent_slug,
    project_id: row.project_id,
    skill_name: row.skill_name,
    skill_version: row.skill_version,
    started_at: row.started_at,
    ended_at: row.ended_at,
    status: row.status,
    // Legacy rows (pre-L2-2) are Lambda-side by construction — the
    // client-side write path is what introduced the field.
    execution_surface: row.execution_surface ?? "lambda",
    // Prefer the explicit top-level business summary; fall back to the
    // artifact preview for CCR/legacy rows that only carried an artifact.
    summary: row.summary ?? row.artifact_ref?.summary ?? "",
    artifact: row.artifact_ref,
    error: row.error,
    binding_idx: row.binding_idx,
    reason_code: row.reason_code,
    repeat_count: row.repeat_count,
  };
}

async function listAgentPortfolio(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const projectId = qs.project_id;
  if (!projectId) {
    return reply(400, {
      error: "missing_project_id",
      detail:
        "GET /agents/{slug}/portfolio requires ?project_id= — portfolio is per-client (the dispatch agency only shows you the work the agent did *for you*).",
    });
  }
  const limit = Math.min(
    Math.max(parseInt(qs.limit ?? `${PAGE_SIZE_DEFAULT}`, 10) || PAGE_SIZE_DEFAULT, 1),
    PAGE_SIZE_MAX,
  );
  const status = qs.status as ExecStatus | undefined;
  const rows = await listExecutions({
    agent_slug: slug,
    from: qs.from,
    to: qs.to,
    status,
    limit: PAGE_SIZE_MAX, // upper-bound the GSI1 fetch, then post-filter
  });
  const filtered = rows.filter((r) => r.project_id === projectId);
  filtered.sort((a, b) => b.started_at.localeCompare(a.started_at));
  return reply(200, { items: filtered.slice(0, limit).map(toEngagementView) });
}

async function createEngagementRoute(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const authed = await validateEngagementWriteBearer(event);
  if (!authed) return reply(401, { error: "unauthorized" });

  if (!event.body) return reply(400, { error: "missing_body" });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  // Required fields. The client (RepoA) computes timestamps because the
  // execution happened on their side; we trust them for audit purposes
  // per the R-N1(b) "best-effort" posture.
  const required: Array<keyof typeof parsed> = [
    "project_id",
    "skill_name",
    "skill_version",
    "started_at",
    "ended_at",
    "status",
  ];
  const missing = required.filter((k) => parsed[k] === undefined);
  if (missing.length > 0) {
    return reply(400, { error: "missing_fields", missing });
  }
  const projectId = parsed.project_id;
  if (typeof projectId !== "string") {
    return reply(400, { error: "invalid_project_id" });
  }
  // Timestamps are client-supplied but must be real ISO-8601 instants:
  // started_at is the ledger's sort key, and a garbage value ("x") sorts above
  // every real timestamp — it then wins every "last run" pick and blanked the
  // console /agents page (2026-11-10). Reject, and normalise to UTC `Z` form so
  // lexicographic window compares stay correct.
  if (!isIsoTimestamp(parsed.started_at) || !isIsoTimestamp(parsed.ended_at)) {
    return reply(400, {
      error: "invalid_timestamp",
      detail: "started_at and ended_at must be ISO-8601 date-times with a zone (e.g. 2026-11-10T09:00:00Z)",
    });
  }
  parsed.started_at = new Date(parsed.started_at).toISOString();
  parsed.ended_at = new Date(parsed.ended_at).toISOString();
  const status = parsed.status;
  if (status !== "ok" && status !== "throw" && status !== "skipped" && status !== "failed_artefact_redaction") {
    return reply(400, { error: "invalid_status", detail: "status must be one of ok|throw|skipped|failed_artefact_redaction" });
  }

  // Optional structured failure fields (#664 slice 1). Both are closed-shape:
  // a bad value is a 400, never silently dropped (W-4).
  let bindingIdx: number | undefined;
  if (parsed.binding_idx !== undefined && parsed.binding_idx !== null) {
    if (typeof parsed.binding_idx !== "number" || !Number.isInteger(parsed.binding_idx) || parsed.binding_idx < 0) {
      return reply(400, { error: "invalid_binding_idx", detail: "binding_idx must be a non-negative integer" });
    }
    bindingIdx = parsed.binding_idx;
  }
  let reasonCode: ReasonCode | undefined;
  if (parsed.reason_code !== undefined && parsed.reason_code !== null) {
    if (typeof parsed.reason_code !== "string" || !(REASON_CODES as readonly string[]).includes(parsed.reason_code)) {
      return reply(400, { error: "invalid_reason_code", detail: `reason_code must be one of ${REASON_CODES.join("|")}` });
    }
    reasonCode = parsed.reason_code as ReasonCode;
  }
  // Skip vs failure is structural: a run that attempted a write or pre-flight
  // and was refused is `throw`, not `skipped`. Only `source_unreachable` may
  // ride on a skip (the live inputs were down; nothing was attempted).
  if (status === "skipped" && reasonCode !== undefined && reasonCode !== "source_unreachable") {
    return reply(422, {
      error: "skipped_with_failure_reason",
      detail: "status=skipped may only carry reason_code=source_unreachable; a refused write or pre-flight is status=throw",
    });
  }

  // Optional operator notice (closed shape, shared/notify.ts): raised on the
  // Notifications page whatever the status, for a run that left the operator
  // something to act on. A bad shape is a 400, never silently dropped (W-4).
  let notice: EngagementNotice | undefined;
  if (parsed.notice !== undefined && parsed.notice !== null) {
    const n = parseEngagementNotice(parsed.notice);
    if ("error" in n) return reply(400, { error: "invalid_notice", detail: n.error });
    notice = n.notice;
  }

  // Validate the optional artifact shape if present.
  const rawArtifact = parsed.artifact;
  let artifactRef: ArtifactRef | undefined;
  if (rawArtifact !== undefined && rawArtifact !== null) {
    if (typeof rawArtifact !== "object") {
      return reply(400, { error: "invalid_artifact" });
    }
    const a = rawArtifact as Record<string, unknown>;
    if (
      typeof a.uri !== "string" ||
      typeof a.content_hash !== "string" ||
      typeof a.content_type !== "string" ||
      typeof a.size_bytes !== "number" ||
      typeof a.summary !== "string"
    ) {
      return reply(400, {
        error: "invalid_artifact",
        detail: "artifact requires {uri, content_hash, content_type, size_bytes, summary}",
      });
    }
    artifactRef = {
      uri: a.uri,
      content_hash: a.content_hash,
      content_type: a.content_type,
      size_bytes: a.size_bytes,
      summary: a.summary.slice(0, 512),
    };
  }

  // Optional top-level business summary of the engagement — what the unit of
  // work accomplished, in the client's words. This is what the portfolio /
  // RUNS·DELIVERABLES UI renders; without it an artifact-less engagement
  // (e.g. a pr-review) shows "no summary". Distinct from artifact.summary
  // (a file-deliverable preview). Sliced to 512 to match that convention and
  // keep the EXEC item small; a non-string or empty value is simply dropped.
  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim().length > 0
      ? parsed.summary.slice(0, 512)
      : undefined;

  // ULID-shaped; client-supplied is fine but we generate if missing so
  // the response always carries an engagement_id the client can follow up
  // on. Time-monotonic ULIDs aren't required for the engagements path —
  // a random ULID-shaped string is sufficient for the partition key.
  const exec_ulid =
    typeof parsed.engagement_id === "string" && parsed.engagement_id.length > 0
      ? (parsed.engagement_id as string)
      : generateUlid();

  // #664 slice 2: extend / reset the repeat-failure streak, and stamp the
  // resulting count on the row. The streak is a derived projection (W-2), so a
  // store failure must not lose the engagement itself: log loudly (W-4) and
  // write the row without a count; `replayStreaks` can rebuild the projection.
  let repeatCount: number | undefined;
  try {
    repeatCount = await recordStreakEvent({
      agent_slug: slug,
      skill_name: parsed.skill_name as string,
      status,
      reason_code: reasonCode,
      exec_ulid,
      started_at: parsed.started_at as string,
      binding_idx: bindingIdx,
    });
  } catch (err) {
    console.error(JSON.stringify({ evt: "streak-update-failed", agent_slug: slug, skill: parsed.skill_name, error: String(err) }));
  }

  try {
    const row = await appendExecution({
      project_id: asProjectId(projectId),
      agent_slug: slug as AgentMetaRow["slug"],
      exec_ulid,
      skill_name: parsed.skill_name as string,
      skill_version: parsed.skill_version as string,
      started_at: parsed.started_at as string,
      ended_at: parsed.ended_at as string,
      status: status as ExecStatus,
      used_credential_types:
        Array.isArray(parsed.used_credential_types) && parsed.used_credential_types.every((x) => typeof x === "string")
          ? (parsed.used_credential_types as string[])
          : undefined,
      inputs_hash: typeof parsed.inputs_hash === "string" ? parsed.inputs_hash : undefined,
      artifact_ref: artifactRef,
      summary,
      binding_idx: bindingIdx,
      reason_code: reasonCode,
      repeat_count: repeatCount,
      // This single write surface records every off-Lambda execution. The
      // optional `execution_surface` says which produced it: `ccr` for the
      // generic CCR agent-runner routine's per-task write-back (ADR-0005
      // item 5 — the framework activity ledger), or `client` (default) for an
      // external R-N1(b) engagement POST. Missing/invalid → `client`, the
      // original engagement behaviour. (`lambda` is the retired runner and is
      // not accepted from the wire.)
      execution_surface: parsed.execution_surface === "ccr" ? "ccr" : "client",
      error: typeof parsed.error === "string" ? parsed.error : undefined,
      notice,
    });
    return reply(201, { engagement: toEngagementView(row) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Membership write-gate removed 2026-06-08 (C-3): appendExecution no
    // longer throws "cross-project denial", so there is no 403 non-member
    // path here anymore. Any holder of the engagement-write Bearer token may
    // record an engagement against any project_id.
    if (msg.startsWith("invalid project_id")) {
      return reply(400, { error: "invalid_project_id", detail: msg });
    }
    throw err;
  }
}

// Lightweight ULID-shaped id generator. Crockford base32, 26 chars, no
// time monotonicity guarantee — sufficient for an EXEC row's partition
// key on a write that already carries client-supplied started_at.
function generateUlid(): string {
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  for (let i = 0; i < 26; i++) {
    out += ALPHABET[Math.floor(Math.random() * 32)];
  }
  return out;
}

/**
 * Validate the engagement-write bearer token. Mirrors the
 * validateFeedWriteBearer pattern: constant-time compare, cached for
 * Lambda warm lifetime. Returns false on any miss — handler maps to 401.
 */
async function validateEngagementWriteBearer(
  event: APIGatewayProxyEventV2,
): Promise<boolean> {
  const headers = event.headers ?? {};
  const raw = headers.authorization ?? headers.Authorization;
  if (!raw || !raw.startsWith("Bearer ")) return false;
  const presented = raw.slice("Bearer ".length).trim();
  if (presented.length === 0) return false;

  // Primary path (ADR-0005): a short-lived engagement-write token minted in
  // DynamoDB — by the orchestrator per fire (cron), or by an operator-
  // credentialed session via workforce/scripts/record-engagement.mjs
  // (interactive). No static secret needed for either.
  try {
    if (await isValidEngagementToken(presented)) return true;
  } catch {
    // DDB read error — fall through to the static path rather than 500.
  }

  // Fallback: the long-lived capability token external (Phase 7) clients hold.
  let expected = _engagementWriteTokenCache;
  if (!expected) {
    try {
      const out = await sm.send(new GetSecretValueCommand({ SecretId: ENGAGEMENT_WRITE_TOKEN_SECRET }));
      if (!out.SecretString) return false;
      const v = JSON.parse(out.SecretString) as { token?: unknown };
      if (typeof v.token !== "string" || v.token.length === 0) return false;
      expected = v.token;
      _engagementWriteTokenCache = expected;
    } catch {
      return false;
    }
  }

  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * POST /agents/{slug}/memory — the memory-curation Cadence's bounded write
 * path (ADR-0020, Epic-018 Story 4). Body shape:
 *   { body: string, allow_shrink?: boolean }
 *
 * The bearer token authorises exactly one mutation class — the `memory`
 * profile block ({ last_updated, body }, ADR-0019) — never any other
 * persona-row field; every other identity/config mutation stays on the
 * IAM-authed PATCH path (W-5). Server-side gates, all fail-closed:
 *   - ADR-0019 content contract (title, `Curated:` date → last_updated,
 *     mandatory Mission anchor, non-hollow floor, 16 KB S17 ceiling)
 *   - shrink guard: a revision under MEMORY_SHRINK_FLOOR of the existing
 *     body is refused unless the caller declares allow_shrink — the
 *     degenerate-LLM-output failure mode must not wipe a memory silently
 *   - the write lands its own AUDIT# row (actor "memory-writer (bearer)")
 *     so the weekly config digest reviews curation like any config change.
 */
async function updateMemoryRoute(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const authed = await validateMemoryWriteBearer(event);
  if (!authed) {
    return reply(401, { error: "unauthorized", detail: "POST /agents/{slug}/memory requires a valid memory-write bearer token." });
  }

  if (!event.body) return reply(400, { error: "missing_body" });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }
  const nextBody = parsed.body;
  if (typeof nextBody !== "string" || nextBody.length === 0) {
    return reply(400, { error: "missing_memory_body", detail: "body must be the non-empty MEMORY.md document string" });
  }
  const allowShrink = parsed.allow_shrink === true;

  const existing = await getItem<AgentMetaRow>(agentPk(slug), "META");
  if (!existing || existing.archived === true) {
    return reply(404, { error: "agent_not_found", slug });
  }

  const check = validateMemoryDocument(nextBody);
  if (check.violations.length > 0 || check.last_updated === null) {
    return reply(422, { error: "memory_rejected", violations: check.violations });
  }
  const existingBody =
    existing.memory && typeof (existing.memory as Record<string, unknown>).body === "string"
      ? ((existing.memory as Record<string, unknown>).body as string)
      : undefined;
  if (!allowShrink && isSuspiciousShrink(existingBody, nextBody)) {
    return reply(422, {
      error: "memory_rejected",
      violations: [
        `revision shrinks the existing memory below ${MEMORY_SHRINK_FLOOR * 100}% of its prior length (${existingBody?.length} → ${nextBody.length} chars); re-send with allow_shrink:true only if the shrink is deliberate`,
      ],
    });
  }
  const memory = { last_updated: check.last_updated, body: nextBody };
  if (JSON.stringify(memory).length > MEMORY_BLOCK_MAX_CHARS) {
    return reply(422, { error: "memory_rejected", violations: [`serialized memory block exceeds the ${MEMORY_BLOCK_MAX_CHARS}-char S17 ceiling`] });
  }

  const updated = await updateOperational<AgentMetaRow>(agentPk(slug), "META", { memory });
  // Same audit ledger as the IAM PATCH path — the bearer principal is
  // named explicitly since there is no IAM identity on this route.
  await appendAgentAudit(
    slug,
    "memory-writer (bearer)",
    "identity",
    diffChanges({ memory: existing.memory ?? null } as Record<string, unknown>, { memory }),
  );
  return reply(200, {
    ok: true,
    slug,
    memory: { last_updated: memory.last_updated, body_chars: nextBody.length },
    updated_at: (updated as unknown as Record<string, unknown>).updated_at,
  });
}

/**
 * POST /dispatch — fire an already-declared binding NOW (adr-0025).
 *
 * Body: `{ agent_slug, skill, project_id, reason? }`. The (skill, project_id)
 * pair — not a binding index — is the contract: the caller is a skill script
 * that knows which cadence should pick the work up, not which slot it occupies
 * on some persona's META row.
 *
 * The route is deliberately thin and refuses rather than improvises:
 *   401  the bearer is not a live dispatch token,
 *   404  the pair names no binding on that agent (nothing is invented here —
 *        R-N4 keeps "what may run" a bindings[] question),
 *   409  the debounce slot is held by a dispatch inside the window,
 *   202  handed to the orchestrator, which does the credential resolution and
 *        the CCR fire on its own privileges.
 *
 * 409 is a normal, expected answer, not a failure: the work is on a queue that
 * a live run will drain. Callers treat every non-2xx as "the cron backstop
 * owns it" and carry on.
 */
async function dispatchBindingRoute(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const authed = await validateDispatchBearer(event);
  if (!authed) {
    return reply(401, { error: "unauthorized", detail: "POST /dispatch requires a valid dispatch capability token." });
  }
  const body = parseJsonBody(event.body);
  if (!body) return reply(400, { error: "invalid_json" });
  const parsed = parseDispatchRequest(body);
  if ("error" in parsed) return reply(400, { error: "invalid_request", detail: parsed.error });

  // Resolve WHO runs this cadence. The caller may name the persona, but the
  // normal case omits it: a skill script knows which cadence should pick the
  // work up, not which persona is bound to it, and bindings[] is where that
  // answer lives (R-N4). "Nobody is bound" is a first-class 404 — it is the
  // failure that stranded PSVL/asp-cloud#692/#693 in the author lane.
  let slug: string;
  let bindingIdx: number;
  if (parsed.agent_slug) {
    const agent = await getItem<AgentMetaRow>(agentPk(parsed.agent_slug), "META");
    const target = resolveDispatchTarget(agent, { ...parsed, agent_slug: parsed.agent_slug });
    if (!target.ok) {
      const status = target.code === "agent_not_found" || target.code === "binding_not_found" ? 404 : 409;
      return reply(status, { error: target.code, detail: target.detail });
    }
    slug = parsed.agent_slug;
    bindingIdx = target.binding_idx;
  } else {
    const owners = await findDispatchOwners(parsed.skill, parsed.project_id);
    if (owners.length === 0) {
      return reply(404, {
        error: "binding_not_found",
        detail:
          `no active agent has a ${parsed.skill} binding on project ${parsed.project_id} — ` +
          "the cadence is not wired for this project, so nothing can pick this queue up (wire it, or the sweep will escalate)",
      });
    }
    if (owners.length > 1) {
      return reply(409, {
        error: "ambiguous_binding",
        detail: `${owners.length} agents are bound to ${parsed.skill}@${parsed.project_id} (${owners.map((o) => o.slug).join(", ")}) — name one with agent_slug`,
      });
    }
    slug = owners[0]!.slug;
    bindingIdx = owners[0]!.binding_idx;
  }

  const claim = await claimDispatchSlot(slug, parsed.skill, parsed.project_id);
  if (!claim.claimed) {
    return reply(409, {
      error: "debounced",
      detail:
        `a ${parsed.skill}@${parsed.project_id} dispatch already fired at ${claim.last_dispatched_at ?? "recently"} — ` +
        "that run drains the queue this request would have created",
      last_dispatched_at: claim.last_dispatched_at,
    });
  }

  if (!ORCHESTRATOR_FUNCTION) {
    console.error(JSON.stringify({ event: "dispatch_function_unset", slug, skill: parsed.skill }));
    return reply(503, { error: "dispatch_unavailable", detail: "ORCHESTRATOR_FUNCTION is not configured" });
  }
  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: ORCHESTRATOR_FUNCTION,
        InvocationType: "Event",
        Payload: Buffer.from(
          JSON.stringify({
            dispatch: {
              agent_slug: slug,
              binding_idx: bindingIdx,
              reason: parsed.reason,
              requested_by: "POST /dispatch",
            },
          }),
        ),
      }),
    );
  } catch (err) {
    console.error(JSON.stringify({
      event: "dispatch_invoke_failed",
      slug,
      skill: parsed.skill,
      error: err instanceof Error ? err.message : String(err),
    }));
    return reply(502, { error: "dispatch_failed", detail: "orchestrator invoke failed — the binding's cron still owns this queue" });
  }
  console.log(JSON.stringify({
    event: "dispatch_accepted",
    slug,
    skill: parsed.skill,
    project_id: parsed.project_id,
    binding_idx: bindingIdx,
    dispatch_reason: parsed.reason,
  }));
  return reply(202, {
    ok: true,
    agent_slug: slug,
    skill: parsed.skill,
    project_id: parsed.project_id,
    binding_idx: bindingIdx,
  });
}

/** Scan the roster for active agents bound to (skill, project). Paged the same
 *  way the orchestrator's own binding scan is; at single-operator scale
 *  (C-3, ~15 personas) this is one page in practice. */
async function findDispatchOwners(skill: string, projectId: string): Promise<Array<{ slug: string; binding_idx: number }>> {
  const owners: Array<{ slug: string; binding_idx: number }> = [];
  let cursor: string | undefined;
  do {
    const page = await scanPrefix<AgentMetaRow>("AGENT#", "META", 100, cursor);
    cursor = page.cursor;
    owners.push(...selectDispatchAgents(page.items, skill, projectId));
  } while (cursor);
  return owners;
}

/**
 * Validate the dispatch bearer token (adr-0025). One path only — a
 * short-lived DDB-minted token (AUTH#DISPATCH, one per fire that carries a
 * dispatch-capable skill). Unlike the engagement/memory validators there is
 * no static-secret fallback: this capability starts a *fire*, so the only
 * legitimate holder is a session the orchestrator itself started.
 */
async function validateDispatchBearer(event: APIGatewayProxyEventV2): Promise<boolean> {
  const headers = event.headers ?? {};
  const raw = headers.authorization ?? headers.Authorization;
  if (!raw || !raw.startsWith("Bearer ")) return false;
  const presented = raw.slice("Bearer ".length).trim();
  if (presented.length === 0) return false;
  try {
    return await isValidDispatchToken(presented);
  } catch (err) {
    console.error(JSON.stringify({
      event: "dispatch_token_check_failed",
      error: err instanceof Error ? err.message : String(err),
    }));
    return false;
  }
}

/**
 * Validate the memory-write bearer token (ADR-0021, superseding ADR-0020).
 * Mirrors validateEngagementWriteBearer's two-path shape: the primary path
 * is a short-lived DDB-minted token (AUTH#MEMORY_WRITE, one per
 * memory-curation fire — shared/memory-write-token.ts); the static
 * `wf/projects/agent-workforce/workforce.memory_write_token` secret from
 * ADR-0020 survives as the fallback (constant-time compare, cached for the
 * Lambda's warm lifetime). Returns false on any miss — handler maps to 401.
 */
async function validateMemoryWriteBearer(event: APIGatewayProxyEventV2): Promise<boolean> {
  const headers = event.headers ?? {};
  const raw = headers.authorization ?? headers.Authorization;
  if (!raw || !raw.startsWith("Bearer ")) return false;
  const presented = raw.slice("Bearer ".length).trim();
  if (presented.length === 0) return false;

  // Primary path (ADR-0021): a short-lived token minted in DynamoDB — by
  // the orchestrator per memory-curation fire. No static secret needed.
  try {
    if (await isValidMemoryWriteToken(presented)) return true;
  } catch {
    // DDB read error — fall through to the static path rather than 500.
  }

  // Fallback: the long-lived capability token from ADR-0020.
  let expected = _memoryWriteTokenCache;
  if (!expected) {
    try {
      const out = await sm.send(new GetSecretValueCommand({ SecretId: MEMORY_WRITE_TOKEN_SECRET }));
      if (!out.SecretString) return false;
      const v = JSON.parse(out.SecretString) as { token?: unknown };
      if (typeof v.token !== "string" || v.token.length === 0) return false;
      expected = v.token;
      _memoryWriteTokenCache = expected;
    } catch {
      return false;
    }
  }

  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * POST /agents/{slug}/open-external-pr — Phase 7 PR6 runner dispatch hookup.
 *
 * The CCR agent-runner calls this endpoint from a skill's write-script after
 * the LLM generates the PR body. This Lambda resolves the project's
 * `github.token` from Secrets Manager (the CCR session never touches AWS
 * resources directly) and calls `openExternalPr` (shared/external-pr.ts) to
 * open a pull request on the external repo, per R-N9.
 *
 * Auth: engagement-write bearer token (same token the CCR session uses for
 * `POST /agents/{slug}/engagements`). Same trust level: if a caller can record
 * an engagement for this agent, it can open a PR on its behalf.
 *
 * Body fields:
 *   project_id  — the workforce project id whose github.token credential to use
 *   skill_name  — the skill that produced this deliverable (for the PR body)
 *   run_id      — the ULID/UUID for this execution (for the branch name)
 *   path        — repo-relative file path to create/replace in the external repo
 *   body        — UTF-8 PR body (the skill's deliverable content)
 *
 * Returns: { pr_url, pr_number, branch_name }
 */

/** Allowed characters for slug and run_id path/body parameters. */
const SAFE_IDENT = /^[A-Za-z0-9_-]{1,64}$/;

async function openExternalPrRoute(
  slug: string,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const authed = await validateEngagementWriteBearer(event);
  if (!authed) {
    return reply(401, { error: "unauthorized", detail: "POST /agents/{slug}/open-external-pr requires the engagement-write bearer token." });
  }

  // A1: validate slug from path parameter
  if (!SAFE_IDENT.test(slug)) {
    return reply(400, { error: "invalid_field", field: "slug" });
  }

  if (!event.body) return reply(400, { error: "missing_body" });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(event.body) as Record<string, unknown>;
  } catch {
    return reply(400, { error: "invalid_json" });
  }

  const { project_id, skill_name, run_id, path: filePath, body: prBody } = parsed;
  if (typeof project_id !== "string" || project_id.length === 0)
    return reply(400, { error: "missing_field", field: "project_id" });
  if (typeof skill_name !== "string" || skill_name.length === 0)
    return reply(400, { error: "missing_field", field: "skill_name" });
  if (typeof run_id !== "string" || run_id.length === 0)
    return reply(400, { error: "missing_field", field: "run_id" });
  // A1: validate run_id format
  if (!SAFE_IDENT.test(run_id))
    return reply(400, { error: "invalid_field", field: "run_id" });
  if (typeof filePath !== "string" || filePath.length === 0)
    return reply(400, { error: "missing_field", field: "path" });
  // A1: reject path with .. segments, leading /, or .git/.github segments
  if (
    filePath.startsWith("/") ||
    filePath.split("/").some((seg) => seg === ".." || seg === ".git" || seg === ".github")
  ) {
    return reply(400, { error: "invalid_field", field: "path" });
  }
  if (typeof prBody !== "string" || prBody.length === 0)
    return reply(400, { error: "missing_field", field: "body" });

  // E2: verify the agent exists and is not archived before touching Secrets
  // Manager. The "bound to project_id" check (RAL-007) is accepted risk —
  // bindings live in DDB and querying them adds a cross-partition read;
  // the engagement-write bearer already scopes the caller to known agents.
  const agentRow = await getItem<AgentMetaRow>(agentPk(slug), "META");
  if (!agentRow || agentRow.archived) {
    return reply(404, { error: "agent_not_found", slug });
  }

  const project = await getProject(asProjectId(project_id));
  if (!project) return reply(404, { error: "project_not_found", project_id });

  if (!project.github_owner || !project.github_repo) {
    return reply(422, {
      error: "project_missing_repo",
      detail: `project "${project_id}" has no github_owner or github_repo configured`,
    });
  }

  // A2: resolve credential through a single helper — no inline secret parse
  // in the route handler itself.
  const credResult = await resolveGithubCredential(project.project_id);
  if ("_err" in credResult) {
    return reply(424, { error: credResult._err, credential_type: "github.token" });
  }

  try {
    const result = await openExternalPr({
      project_id,
      agent_slug: slug,
      skill_name: skill_name as string,
      run_id: run_id as string,
      path: filePath as string,
      body: prBody as string,
      github: credResult,
    });
    return reply(201, result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: "open_external_pr_failed", slug, project_id, error: msg }));
    return reply(502, { error: "github_api_error", detail: msg.slice(0, 500) });
  }
}

/**
 * Resolves a project's GitHub credential through the shared `getCredential`
 * resolver (project-scoped path with the Epic-010 fallbacks) and maps its
 * failures to typed errors. Unexpected SM errors re-throw so the outer
 * handler's 500 mapping fires (W-4 fail-loud).
 */
async function resolveGithubCredential(
  projectId: string,
): Promise<GithubSecret | { _err: "credential_not_provisioned" | "credential_malformed" }> {
  let cred: GithubSecret;
  try {
    cred = await getCredential<GithubSecret>(asProjectId(projectId), "github.token");
  } catch (err) {
    if (err instanceof Error && err.name === "ResourceNotFoundException") {
      return { _err: "credential_not_provisioned" };
    }
    if (err instanceof SyntaxError) return { _err: "credential_malformed" };
    throw err;
  }
  if (!cred || typeof cred.token !== "string" || cred.token.length === 0) {
    return { _err: "credential_malformed" };
  }
  return { token: cred.token };
}

function reply(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    },
    body: JSON.stringify(body),
  };
}
