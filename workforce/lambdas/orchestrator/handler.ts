// wf-orchestrator Lambda handler.
//
// Driven by a single EventBridge rule wf-orchestrator-tick-{stage} that
// fires every 2 hours. On each tick (in order):
//
//   A. Poll Ren's pending pr DELIV rows. For each one:
//        - findRecentPRs(owner, repo, dispatch_branch, dispatched_at)
//        - On match: update DELIV pr_url + status=ok + published_at.
//        - 24h elapsed without match: status=timeout + error_message.
//
//   B. Scan all AGENT#*/META rows.
//   C. For each non-paused / non-archived agent, iterate its bindings[].
//      For each binding, evaluate its cron against a 120-minute window. If
//      matchesNow returns true, async-invoke wf-agent-runner-{stage} with
//      { agent, binding_idx }.
//   D. Skip a binding if its (agent, skill, project) slot was claimed within a
//      per-skill dedup window — guards against same-window double-fire (a
//      Lambda retry of the same tick). The claim is the atomic conditional
//      write of shared/dispatch.ts, so it is also what keeps the budget charge
//      to one per logical fire (#685).
//
// The same handler also serves an EXPLICIT, single-binding fire (adr-0025).
// When the event carries `{ dispatch: { agent_slug, binding_idx } }` — sent by
// the agents-api's `POST /dispatch` route after it validated the capability
// token, resolved the binding and claimed the debounce slot — the cron scan is
// skipped entirely and that one binding is prepared and fired through the same
// CCR path. Nothing about *what* runs changes; only *when* it starts.

import type { Context } from "aws-lambda";
import {
  agentPk,
  isOrchestratorOwnedCcr,
  type AgentBinding,
  type AgentMetaRow,
} from "../shared/agent.js";
import { scanPrefix, queryBySkPrefix, updateOperational, getItem } from "../shared/ddb.js";
import {
  claimDispatchSlot,
  isOrchestratorDispatchEvent,
  releaseDispatchSlot,
  type OrchestratorDispatchEvent,
} from "../shared/dispatch.js";
import { matchesNow } from "../shared/cron-match.js";
import { findRecentPRs } from "../shared/github.js";
import { fireCcrRoutine, routineIdFromSpec, type CcrFireTask } from "../shared/ccr-fire.js";
import { appendExecution, asProjectId, getCredential, selfProjectId, type ProjectId } from "../shared/project.js";
import { dispatchBatchFailureNotification, notify, prepFailureNotification } from "../shared/notify.js";
import { mintEngagementToken } from "../shared/engagement-token.js";
import { mintMemoryWriteToken } from "../shared/memory-write-token.js";
import { mintDispatchToken } from "../shared/dispatch-token.js";
import { SKILL_REQUIRES } from "../shared/skill-registry-generated.js";
import { getMonthSpend, recordCapReached, recordEstimatedSpend, wouldBreachBudget } from "../shared/budget.js";
import { estimateFireCostUsd } from "../shared/fire-cost-estimate.js";
import { effectiveBudgetUsd } from "../shared/agent.js";

import { newUlid, type DelivRow } from "../shared/task.js";


const STAGE = process.env.STAGE;
const TICK_WINDOW_MINUTES = parseInt(process.env.TICK_WINDOW_MINUTES ?? "5", 10);
if (!STAGE) throw new Error("STAGE env var is required");

// Per-skill dedup window. The orchestrator skips a binding when its
// (agent, skill, project) dispatch slot was claimed within this many minutes.
// The table is keyed by skill name so the dedup tracks the actual cadence
// (a 6h heartbeat skill needs a shorter dedup than a biweekly plan).
//
// Fallback DEFAULT_DEDUP_MINUTES applies to skills not listed here.
const DEFAULT_DEDUP_MINUTES = 60;
const DEDUP_MINUTES_BY_SKILL: Record<string, number> = {
  "discord-heartbeat": 30,     // 30m — well under the 2-hourly cadence (cron(20 0/2 …)); skip-safe with wide margin
  "feed-post": 30,             // 30m — guards same-window double-fire of the daily cadence (cron(M H ? * * *)).
  "article-level2": 30,        // 30m — well under Elena's 2-hourly L1→L2 cadence (cron(0 0/2 …)); skip-safe with wide margin
  "design-note": 60 * 24 * 6,
  "positioning-write": 60 * 24 * 6,
  "code-task-brief": 60 * 12,  // 12h — Ren's daily
};

// Polling Ren's pending PR DELIVs.
const ENGINEER_SLUG = process.env.ENGINEER_SLUG ?? "ren";
const ENGINEER_OWNER = process.env.ENGINEER_OWNER ?? "refluster";
const ENGINEER_REPO = process.env.ENGINEER_REPO ?? "ai-native-article";
const ENGINEER_TIMEOUT_MIN = parseInt(process.env.ENGINEER_TIMEOUT_MIN ?? "1440", 10);

export interface OrchestratorResult {
  ticked_at: string;
  scanned: number;
  dispatched: Array<{ slug: string; binding_idx: number; skill: string }>;
  skipped: Array<{ slug: string; binding_idx: number; skill: string; reason: string }>;
  pr_polls: {
    pending_seen: number;
    promoted_ok: Array<{ deliv_id: string; pr_url: string }>;
    timed_out: Array<{ deliv_id: string }>;
  };
}

/** Per-routine batch collector: routineId → (tasks, slot-aligned audit items).
 *  The two arrays stay parallel — same length, same order — so flush-time
 *  bookkeeping can pair each task with its (slug, binding_idx, skill)
 *  audit entry to push into dispatched[] or skipped[] depending on the
 *  batch outcome. Keyed by routineId because each routine has its own
 *  /fire URL + token in wf/ccr/{routineId}. */
type CcrBatchSlot = {
  tasks: CcrFireTask[];
  items: Array<{ slug: string; binding_idx: number; skill: string; project: string }>;
  /** Parallel to `items`: the slot each one claimed, given back if the batch POST fails. */
  held: HeldSlot[];
};

/** A dispatch slot this tick claimed and has not yet fired against. */
type HeldSlot = { slug: string; skill: string; project: string; claimed_at: string };

/** Best-effort give-back of a claimed slot whose fire did not happen, so a
 *  retry of the tick is not deduped away. Failure is logged, never thrown: the
 *  worst case is one skipped window, which the next cron match recovers. */
async function releaseHeldSlot(held: HeldSlot | undefined): Promise<void> {
  if (!held) return;
  try {
    await releaseDispatchSlot(held.slug, held.skill, held.project, held.claimed_at);
  } catch (err) {
    console.error(JSON.stringify({
      event: "dispatch-slot-release-failed",
      slug: held.slug,
      skill: held.skill,
      reason: err instanceof Error ? err.message : String(err),
    }));
  }
}

export async function handler(_event: unknown, _context: Context): Promise<OrchestratorResult> {
  const now = new Date();
  const tickedAt = now.toISOString();

  // adr-0025 — explicit single-binding fire. Handled before the cron scan and
  // returns without running it: an on-demand dispatch must not drag the whole
  // tick's worth of crons along with it.
  if (isOrchestratorDispatchEvent(_event)) {
    return await handleDispatch(_event, tickedAt);
  }

  const dispatched: OrchestratorResult["dispatched"] = [];
  const skipped: OrchestratorResult["skipped"] = [];
  const ccrBatchByRoutine = new Map<string, CcrBatchSlot>();
  // Bindings this tick could not prepare: one operator notification for all of
  // them after the scan (#932 review), not one per EXEC row.
  const prepFailures: Array<{ slug: string; skill: string; reason: string }> = [];

  // ADR-0005 item 5: mint ONE short-lived engagement-write token for this
  // fire and inject it into every CCR task, so the routine can record one
  // activity-ledger row per task (POST /agents/{slug}/engagements). Best-
  // effort: a mint failure must not stall the fire — tasks still run, the
  // per-task engagement record is just skipped this cycle.
  let fireEngagementToken: string | undefined;
  try {
    fireEngagementToken = (await mintEngagementToken()).token;
  } catch (err) {
    console.warn(JSON.stringify({ event: "engagement-token-mint-failed", error: err instanceof Error ? err.message : String(err) }));
  }

  // A. Poll Ren's pending PR DELIVs first.
  const pr_polls = await pollEngineerPRs(now);

  // B/C/D. Cron-driven dispatch — iterate every agent × every binding.
  let cursor: string | undefined;
  let scanned = 0;
  do {
    const page = await scanPrefix<AgentMetaRow>("AGENT#", "META", 100, cursor);
    cursor = page.cursor;
    for (const agent of page.items) {
      scanned++;
      // This month's spend for this agent, read lazily on the first binding
      // that would actually dispatch and then carried across the agent's
      // remaining bindings (#661). `undefined` = not read yet.
      let monthSpendUsd: number | undefined;
      // ML-038 / ADR-0037: the advisory-budget stamp is attempted once per
      // agent per tick, and lands once per month (recordCapReached is
      // conditional).
      let capEventAttempted = false;
      if (agent.archived || agent.paused) {
        for (let i = 0; i < (agent.bindings?.length ?? 0); i++) {
          skipped.push({
            slug: agent.slug,
            binding_idx: i,
            skill: agent.bindings[i]!.skill,
            reason: agent.archived ? "archived" : "paused",
          });
        }
        continue;
      }
      for (let i = 0; i < agent.bindings.length; i++) {
        const binding = agent.bindings[i]!;
        // ADR-0005: the orchestrator-tick fires CCR bindings only
        // (executor=claude-code-routine, scheduler=external, invoked_by=api):
        // collect each into a per-routine batch and fire ONE /fire POST per
        // routine after the agent-scan loop. Other bindings (CCR self-schedule,
        // GHA, external non-API) are declarative — fired by their own
        // schedulers. Recorded as skipped for inventory. The legacy
        // async-invoke-Lambda path was removed when wf-agent-runner was retired.
        const ownedCcr = isOrchestratorOwnedCcr(binding);
        if (!ownedCcr) {
          skipped.push({
            slug: agent.slug,
            binding_idx: i,
            skill: binding.skill,
            reason: `non_orchestrator_executor: ${binding.executor}/${binding.trigger?.scheduler}`,
          });
          continue;
        }
        const decision = evaluateBinding(binding, now);
        if (decision.action !== "dispatch") {
          skipped.push({ slug: agent.slug, binding_idx: i, skill: binding.skill, reason: decision.reason });
          continue;
        }
        // #685: the cron matched; now claim the (agent, skill, project) slot.
        // Atomic and conditional, so a retried tick landing in the same window
        // is refused here — before the budget reservation and the ledger charge
        // below, which therefore happen once per logical fire. A claim that
        // cannot be made (DDB error) skips rather than dispatches unguarded.
        const dedupMin = DEDUP_MINUTES_BY_SKILL[binding.skill] ?? DEFAULT_DEDUP_MINUTES;
        const slotProject = binding.project_id ?? "-";
        let held: HeldSlot | undefined;
        try {
          const claim = await claimDispatchSlot(agent.slug, binding.skill, slotProject, now, dedupMin * 60);
          if (!claim.claimed) {
            skipped.push({
              slug: agent.slug,
              binding_idx: i,
              skill: binding.skill,
              reason: `dedup_window (last dispatched ${claim.last_dispatched_at ?? "recently"}, window ${dedupMin}m)`,
            });
            continue;
          }
          held = { slug: agent.slug, skill: binding.skill, project: slotProject, claimed_at: claim.claimed_at! };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.error(JSON.stringify({ event: "dispatch-claim-error", slug: agent.slug, skill: binding.skill, reason }));
          skipped.push({ slug: agent.slug, binding_idx: i, skill: binding.skill, reason: `dispatch_claim_error: ${reason.slice(0, 160)}` });
          continue;
        }
        // W-3, measured where it can be measured (#661): the LLM call happens
        // inside the CCR session, so the data plane charges a MODELLED cost
        // per fire it dispatches. Since ADR-0037 the per-agent budget is
        // advisory — the tick reports the position and never refuses a fire.
        // Reading the month's spend once per agent keeps this one GET per
        // agent-tick.
        const capUsd = effectiveBudgetUsd(agent);
        const planned = estimateFireCostUsd(binding.skill);
        if (monthSpendUsd === undefined) {
          try {
            monthSpendUsd = (await getMonthSpend(agent.slug)).total_usd;
          } catch (err) {
            // A ledger read failure must not become a licence to spend, nor
            // stall the tick: skip this agent's fires for this tick and say so.
            const reason = err instanceof Error ? err.message : String(err);
            console.error(JSON.stringify({ event: "budget-read-error", slug: agent.slug, reason }));
            skipped.push({ slug: agent.slug, binding_idx: i, skill: binding.skill, reason: `budget_read_error: ${reason.slice(0, 160)}` });
            await releaseHeldSlot(held);
            continue;
          }
        }
        if (wouldBreachBudget(monthSpendUsd, capUsd, planned)) {
          // ADR-0037: the per-agent budget is ADVISORY. It never refuses a
          // fire — output continuity outranks staying under a planning
          // figure (operator direction 2026-09-14, after the enforced cap
          // switched off the PR router for three days; ML-038). The month's
          // position is still measured and said loudly: a WARN per tick, and
          // the ledger row is stamped once so /performance can name every
          // agent over its budget. Nothing here changes what is dispatched.
          console.warn(JSON.stringify({
            event: "budget-advisory-exceeded",
            slug: agent.slug,
            skill: binding.skill,
            month_usd: Number(monthSpendUsd.toFixed(4)),
            planned_usd: planned,
            budget_usd: capUsd,
          }));
          if (!capEventAttempted) {
            capEventAttempted = true;
            try {
              if (await recordCapReached(agent.slug, now)) {
                console.warn(JSON.stringify({ event: "budget-advisory-first-crossed", slug: agent.slug, budget_usd: capUsd }));
              }
            } catch (ledgerErr) {
              console.error(JSON.stringify({
                event: "budget-advisory-stamp-failed",
                slug: agent.slug,
                reason: ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr),
              }));
            }
          }
        }
        // Reserve against the cap for the rest of this tick, so an agent with
        // several bindings in one tick cannot overshoot by racing itself. The
        // ledger write happens only if the batch actually fires.
        monthSpendUsd += planned;
        // ownedCcr — pre-resolve credentials, then collect into the
        // routine-id-keyed batch. A failure here (missing project_id,
        // unknown skill, credential read error) is per-task: the bad
        // task is skipped; other tasks in the batch still fire.
        try {
          const routineId = routineIdFromSpec(binding.routine_spec ?? "");
          const task = await prepareCcrTask(agent.slug, i, binding, tickedAt, fireEngagementToken);
          const slot = ccrBatchByRoutine.get(routineId) ?? { tasks: [], items: [], held: [] };
          slot.tasks.push(task);
          slot.items.push({ slug: agent.slug, binding_idx: i, skill: binding.skill, project: held.project });
          slot.held.push(held);
          ccrBatchByRoutine.set(routineId, slot);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.error(JSON.stringify({ event: "ccr-prep-error", slug: agent.slug, skill: binding.skill, reason }));
          skipped.push({ slug: agent.slug, binding_idx: i, skill: binding.skill, reason: `ccr_prep_error: ${reason.slice(0, 200)}` });
          await releaseHeldSlot(held);
          prepFailures.push({ slug: agent.slug, skill: binding.skill, reason });
          // C-4 (#650): `skipped[]` is Lambda-invocation-local — visible only
          // in CloudWatch, not on the agent's Track Record or
          // GET /agents/{slug}/executions. A prep failure is still an
          // attempted fire, so record it on the ledger too (status "throw",
          // same convention tools-api/handler.ts uses for a failed run).
          // Best-effort: a ledger-write failure must not stall the tick or
          // mask the ccr_prep_error reason already logged/skipped above.
          try {
            await appendExecution({
              project_id: ccrPrepErrorProjectId(agent.slug, binding.project_id),
              agent_slug: agent.slug,
              exec_ulid: newUlid(),
              skill_name: binding.skill,
              // No skill-version registry is available at orchestrator
              // runtime (SKILL_REQUIRES carries only requires[]) — "unknown"
              // is honest rather than guessed.
              skill_version: "unknown",
              started_at: tickedAt,
              ended_at: new Date().toISOString(),
              status: "throw",
              used_credential_types: [],
              error: reason.slice(0, 1000),
              // The tick raises ONE notification for all prep failures below.
              notify_on_failure: false,
            });
          } catch (ledgerErr) {
            console.error(JSON.stringify({
              event: "ccr-prep-error-ledger-write-failed",
              slug: agent.slug,
              skill: binding.skill,
              reason: ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr),
            }));
          }
        }
      }
    }
  } while (cursor);

  // notify never throws and is time-bounded; the batches below still fire.
  if (prepFailures.length > 0) await notify(prepFailureNotification(prepFailures));

  // Flush per-routine CCR batches. One POST per routine_id with all
  // its collected tasks. A successful batch promotes every item to
  // dispatched[]; a failed batch puts every item in skipped[] with
  // the same error reason — keeps the audit trail clean.
  for (const [routineId, slot] of ccrBatchByRoutine) {
    if (slot.tasks.length === 0) continue;
    try {
      const fired = await fireCcrRoutine(routineId, { tasks: slot.tasks });
      for (const item of slot.items) dispatched.push({ slug: item.slug, binding_idx: item.binding_idx, skill: item.skill });
      // #661: charge the modelled cost only for fires that actually happened.
      // Best-effort — a ledger write failure must not turn a successful batch
      // into a reported failure, but it must be loud, because an unrecorded
      // fire is exactly how the counter reached zero in the first place.
      for (const item of slot.items) {
        try {
          await recordEstimatedSpend(item.slug, estimateFireCostUsd(item.skill));
        } catch (err) {
          console.error(JSON.stringify({
            event: "budget-estimate-write-failed",
            slug: item.slug,
            skill: item.skill,
            reason: err instanceof Error ? err.message : String(err),
          }));
        }
      }
      // FU-031 class B: breadcrumb EXEC row per dispatched item so the
      // daily audit can detect CCR sessions that die before writing. Written
      // AFTER the cost charge (a fire that happened is charged first) and
      // concurrently; writeDispatchFiredRow never throws, so a slow or failing
      // breadcrumb write can neither skip the cost ledger nor fail the batch.
      await Promise.all(
        slot.items.map((item) =>
          writeDispatchFiredRow({
            slug: item.slug,
            skill: item.skill,
            declaredProject: item.project,
            startedAt: tickedAt,
          }),
        ),
      );
      console.log(JSON.stringify({
        event: "ccr-batch-fired",
        routine_id: routineId,
        task_count: slot.tasks.length,
        session_id: fired.session_id,
        session_url: fired.session_url,
      }));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ event: "ccr-batch-error", routine_id: routineId, task_count: slot.tasks.length, reason }));
      for (const held of slot.held) await releaseHeldSlot(held);
      for (const item of slot.items) {
        skipped.push({
          slug: item.slug,
          binding_idx: item.binding_idx,
          skill: item.skill,
          reason: `ccr_batch_error[${routineId}]: ${reason.slice(0, 180)}`,
        });
      }
      // C-4 / FU-031 class A: a CCR batch POST failure is a dispatch-level
      // event invisible to the EXEC ledger without an explicit write. One
      // best-effort "throw" row per task in the failed batch (mirrors the
      // ccr_prep_error path, #650). The row means "dispatch POST failed",
      // not "no session exists": a timed-out POST can follow a session that
      // really started, so a later ok engagement may coexist with it.
      // One root cause → ONE operator notification for the batch (#932
      // review): the per-task rows below opt out of appendExecution's
      // per-row notification, which would e-mail once per agent × skill.
      const batchErrAt = new Date().toISOString();
      for (let i = 0; i < slot.items.length; i++) {
        const item = slot.items[i]!;
        await writeDispatchThrowRow({
          slug: item.slug,
          skill: item.skill,
          declaredProject: item.project,
          startedAt: tickedAt,
          endedAt: batchErrAt,
          error: `ccr_batch_error[${routineId}]: ${reason.slice(0, 1000)}`,
          ledgerFailureEvent: "ccr-batch-error-ledger-write-failed",
          notifyOnFailure: false,
        });
      }
      await notify(dispatchBatchFailureNotification({ routineId, reason, items: slot.items }));
    }
  }

  const result: OrchestratorResult = { ticked_at: tickedAt, scanned, dispatched, skipped, pr_polls };
  console.log(JSON.stringify({ event: "tick-complete", result }));
  return result;
}

/** Which project a ccr-prep-error EXEC row (#650) should be attributed to:
 *  the binding's own declared project when it's a syntactically valid
 *  ProjectId, else the agent's reserved `self/{slug}` observability project
 *  — selfProjectId's own doc comment names exactly this case ("own
 *  observability"). Covers the "binding missing project_id" prep-error
 *  itself, which by definition has no real target project to attribute to. */
export function ccrPrepErrorProjectId(agentSlug: string, declaredProjectId: string | undefined): ProjectId {
  if (declaredProjectId) {
    try {
      return asProjectId(declaredProjectId);
    } catch {
      // Falls through to self/{slug} — an unparseable declared id is no
      // more usable as a ledger target than a missing one.
    }
  }
  return selfProjectId(agentSlug);
}

/**
 * FU-031 class A: best-effort EXEC "throw" row for a dispatch-level failure.
 * Never throws — a ledger-write failure is logged and swallowed so it can
 * never mask the original error. The "-" project sentinel (a held slot whose
 * binding had no explicit project_id) is treated as undeclared, so the row
 * lands under self/{slug}.
 */
export async function writeDispatchThrowRow(args: {
  slug: string;
  skill: string;
  declaredProject: string | undefined;
  startedAt: string;
  endedAt: string;
  error: string;
  ledgerFailureEvent: string;
  /** false when the caller sends one notification for the whole batch. */
  notifyOnFailure?: boolean;
}): Promise<void> {
  const declared = args.declaredProject !== "-" ? args.declaredProject : undefined;
  try {
    await appendExecution({
      project_id: ccrPrepErrorProjectId(args.slug, declared),
      agent_slug: args.slug,
      exec_ulid: newUlid(),
      skill_name: args.skill,
      skill_version: "unknown",
      started_at: args.startedAt,
      ended_at: args.endedAt,
      status: "throw",
      used_credential_types: [],
      error: args.error,
      notify_on_failure: args.notifyOnFailure,
    });
  } catch (ledgerErr) {
    console.error(JSON.stringify({
      event: args.ledgerFailureEvent,
      slug: args.slug,
      skill: args.skill,
      reason: ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr),
    }));
  }
}

/**
 * FU-031 class B: best-effort EXEC "dispatched" breadcrumb written
 * immediately after a successful CCR fire. The audit reconciles these
 * against later "ok/throw/skipped" rows; a stale unmatched breadcrumb
 * is an orphan dispatch (CCR session died before writing its engagement).
 * Never throws — same contract as writeDispatchThrowRow.
 */
export async function writeDispatchFiredRow(args: {
  slug: string;
  skill: string;
  declaredProject: string | undefined;
  startedAt: string;
}): Promise<void> {
  const declared = args.declaredProject !== "-" ? args.declaredProject : undefined;
  try {
    await appendExecution({
      project_id: ccrPrepErrorProjectId(args.slug, declared),
      agent_slug: args.slug,
      exec_ulid: newUlid(),
      skill_name: args.skill,
      skill_version: "unknown",
      started_at: args.startedAt,
      ended_at: args.startedAt,
      status: "dispatched",
      used_credential_types: [],
    });
  } catch (ledgerErr) {
    console.error(JSON.stringify({
      event: "dispatch-fired-ledger-write-failed",
      slug: args.slug,
      skill: args.skill,
      reason: ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr),
    }));
  }
}

/** Build one CCR task from a binding: resolve the skill's declared credential
 *  types for the binding's project and stamp the fire's engagement token in.
 *  Shared by the cron scan and the on-demand dispatch path so the two can
 *  never compose a task differently (R-N8 — no per-path branches). Throws on
 *  a binding the orchestrator cannot prepare; both callers catch. */
async function prepareCcrTask(
  slug: string,
  bindingIdx: number,
  binding: AgentBinding,
  tickedAt: string,
  fireEngagementToken?: string,
): Promise<CcrFireTask> {
  if (!binding.project_id) {
    throw new Error(`binding missing project_id (CCR batch requires explicit project per PR β)`);
  }
  const requires = SKILL_REQUIRES[binding.skill];
  if (requires === undefined) {
    throw new Error(`skill "${binding.skill}" not in SKILL_REQUIRES map — re-run npm run workforce:skill-registry`);
  }
  const credentials = await resolveCredentialsForTask(binding.project_id, requires);
  // Inject this fire's short-lived engagement-write token (minted by the
  // caller) so the CCR routine can record the task's activity row.
  if (fireEngagementToken) (credentials as Record<string, unknown>).engagement_write_token = fireEngagementToken;
  return {
    agent_slug: slug,
    binding_idx: bindingIdx,
    project_id: binding.project_id,
    ticked_at: tickedAt,
    credentials,
  };
}

/** adr-0025 — fire ONE explicitly-named binding now.
 *
 *  Everything the agents-api could check has already been checked there (token
 *  valid, binding exists and is orchestrator-owned CCR, debounce slot claimed).
 *  What is re-read here is the binding itself: the request carries an index,
 *  and an index resolved against a row read seconds ago in another Lambda is a
 *  claim, not a fact. A mismatch throws rather than firing the wrong skill.
 *
 *  The cron scan is NOT run: this returns a result shaped like a tick with one
 *  dispatched (or skipped) entry, so the audit surface is the same either way. */
async function handleDispatch(event: OrchestratorDispatchEvent, tickedAt: string): Promise<OrchestratorResult> {
  const { agent_slug, binding_idx, reason, requested_by } = event.dispatch;
  const empty: OrchestratorResult["pr_polls"] = { pending_seen: 0, promoted_ok: [], timed_out: [] };
  const base = { ticked_at: tickedAt, scanned: 1, pr_polls: empty };
  const skip = (skill: string, why: string): OrchestratorResult => {
    console.error(JSON.stringify({ event: "dispatch-refused", slug: agent_slug, binding_idx, skill, reason: why, requested_by }));
    return { ...base, dispatched: [], skipped: [{ slug: agent_slug, binding_idx, skill, reason: why }] };
  };

  const agent = await getItem<AgentMetaRow>(agentPk(agent_slug), "META");
  if (!agent) return skip("?", `agent_not_found: ${agent_slug}`);
  if (agent.archived || agent.paused) return skip("?", agent.archived ? "archived" : "paused");
  const binding = agent.bindings?.[binding_idx];
  if (!binding) return skip("?", `binding_idx ${binding_idx} out of range (${agent.bindings?.length ?? 0} bindings)`);
  if (!isOrchestratorOwnedCcr(binding)) {
    return skip(binding.skill, `non_orchestrator_executor: ${binding.executor}/${binding.trigger?.scheduler}`);
  }

  // The tick's dedup-window claim (step D) is deliberately NOT applied. It exists
  // to stop one cron matching twice inside a tick window; an on-demand fire is
  // rate-limited by the agents-api's debounce claim, which is per (skill,
  // project) rather than per agent — the right grain for "work just arrived on
  // this queue" and one this path must not have re-suppressed by an unrelated
  // skill's recent run.
  let fireEngagementToken: string | undefined;
  try {
    fireEngagementToken = (await mintEngagementToken()).token;
  } catch (err) {
    console.warn(JSON.stringify({ event: "engagement-token-mint-failed", error: err instanceof Error ? err.message : String(err) }));
  }

  try {
    const routineId = routineIdFromSpec(binding.routine_spec ?? "");
    const task = await prepareCcrTask(agent_slug, binding_idx, binding, tickedAt, fireEngagementToken);
    const fired = await fireCcrRoutine(routineId, { tasks: [task] });
    console.log(JSON.stringify({
      event: "ccr-dispatch-fired",
      routine_id: routineId,
      slug: agent_slug,
      skill: binding.skill,
      project_id: binding.project_id,
      dispatch_reason: reason,
      requested_by,
      session_id: fired.session_id,
      session_url: fired.session_url,
    }));
    return { ...base, dispatched: [{ slug: agent_slug, binding_idx, skill: binding.skill }], skipped: [] };
  } catch (err) {
    // W-4: loud, and loud in the orchestrator's own error metric — the caller
    // (a CCR session mid-hand-off) treats dispatch as best-effort by design,
    // so this log + the function's error alarm are where a broken dispatch
    // path becomes visible. The cron backstop still owns the queue.
    const why = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: "ccr-dispatch-error", slug: agent_slug, skill: binding.skill, reason: why }));
    // FU-031 class A: on-demand dispatch failures also need a ledger row so
    // the audit sweep can see them. Best-effort; the original error is
    // always rethrown below.
    await writeDispatchThrowRow({
      slug: agent_slug,
      skill: binding.skill,
      declaredProject: binding.project_id,
      startedAt: tickedAt,
      endedAt: new Date().toISOString(),
      error: why.slice(0, 1000),
      ledgerFailureEvent: "ccr-dispatch-error-ledger-write-failed",
    });
    throw err;
  }
}

async function pollEngineerPRs(now: Date): Promise<OrchestratorResult["pr_polls"]> {
  const promoted_ok: OrchestratorResult["pr_polls"]["promoted_ok"] = [];
  const timed_out: OrchestratorResult["pr_polls"]["timed_out"] = [];

  const rows = await queryBySkPrefix<DelivRow>(agentPk(ENGINEER_SLUG), "DELIV#", 100);
  const pending = rows.filter((r) => r.status === "pending" && r.type === "pr");
  if (pending.length === 0) return { pending_seen: 0, promoted_ok, timed_out };

  const earliest = pending.reduce(
    (acc, r) => (r.dispatched_at && r.dispatched_at < acc ? r.dispatched_at : acc),
    now.toISOString(),
  );
  let recentPRs: Awaited<ReturnType<typeof findRecentPRs>> = [];
  try {
    recentPRs = await findRecentPRs(ENGINEER_OWNER, ENGINEER_REPO, `${ENGINEER_SLUG}/`, earliest);
  } catch (err) {
    console.warn("findRecentPRs failed:", err instanceof Error ? err.message : String(err));
    return { pending_seen: pending.length, promoted_ok, timed_out };
  }

  for (const row of pending) {
    const delivId = row.sk.replace("DELIV#", "");
    const branch = row.dispatch_branch ?? `${ENGINEER_SLUG}/${delivId}`;
    const match = recentPRs.find((p) => p.branch === branch);
    if (match) {
      await updateOperational(row.pk, row.sk, {
        pr_url: match.url,
        status: "ok",
        published_at: now.toISOString(),
      });
      promoted_ok.push({ deliv_id: delivId, pr_url: match.url });
      continue;
    }
    const dispatchedAt = row.dispatched_at ?? row.created_at;
    const ageMin = (now.getTime() - Date.parse(dispatchedAt)) / 60_000;
    if (ageMin > ENGINEER_TIMEOUT_MIN) {
      await updateOperational(row.pk, row.sk, {
        status: "timeout",
        error_message: `no PR appeared within ${ENGINEER_TIMEOUT_MIN}min`,
      });
      console.warn(JSON.stringify({ event: "engineer-pr-timeout", deliv_id: delivId, branch, age_min: Math.round(ageMin) }));
      timed_out.push({ deliv_id: delivId });
    }
  }
  return { pending_seen: pending.length, promoted_ok, timed_out };
}

type Decision = { action: "dispatch" } | { action: "skip"; reason: string };

function evaluateBinding(binding: AgentBinding, now: Date): Decision {
  const cron = binding.trigger?.cron;
  if (!cron) {
    return { action: "skip", reason: "binding_missing_cron" };
  }
  let fires: boolean;
  try {
    fires = matchesNow(cron, now, { windowMinutes: TICK_WINDOW_MINUTES });
  } catch (err) {
    return { action: "skip", reason: `cron_parse_error: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!fires) return { action: "skip", reason: "not_scheduled" };

  return { action: "dispatch" };
}

/** Resolve a task's credential bag inline for the CCR fire payload.
 *  Per Q1=A (operator design discussion above PR #176): orchestrator
 *  (the privileged AWS principal) reads each credential from
 *  `wf/projects/{project_id}/{type}` and ships it inline to CCR. CCR
 *  itself never touches Secrets Manager. An empty `requires[]` yields
 *  an empty map; a read error propagates and is caught per-task by the
 *  scan loop's prep-error branch. */

async function resolveCredentialsForTask(
  projectId: string,
  requires: readonly string[],
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if (requires.length === 0) return out;
  const proj = asProjectId(projectId);
  for (const type of requires) {
    // ADR-0021: workforce.memory_write_token is minted per-task into DDB
    // (AUTH#MEMORY_WRITE) rather than read from Secrets Manager — the same
    // dynamic-capability-token shape ADR-0005/ADR-0009 established for the
    // engagement-write token. The credential key + shape presented to the
    // skill script (`{token}`) is unchanged, so this is invisible to
    // memory-curation's SKILL.md / update-memory.mjs contract: only the
    // resolution mechanism moved from static-secret to per-fire mint.
    if (type === "workforce.memory_write_token") {
      const minted = await mintMemoryWriteToken();
      out[type] = { token: minted.token };
      continue;
    }
    // adr-0025: same per-fire dynamic-token shape for the dispatch capability.
    // A skill that hands work to another cadence (pr-autopilot → pr-remediate
    // and back) declares `workforce.dispatch_token` in its requires[]; the
    // token authorises `POST /dispatch` and nothing else, and expires with the
    // fire. There is no static secret to fall back to by design.
    if (type === "workforce.dispatch_token") {
      const minted = await mintDispatchToken();
      out[type] = { token: minted.token };
      continue;
    }
    out[type] = await getCredential<unknown>(proj, type);
  }
  return out;
}

export type { AgentMetaRow };
