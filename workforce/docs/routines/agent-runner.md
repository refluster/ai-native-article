# `agent-runner` — Generic CCR routine for any (agent, skill) binding

**Skill type**: dispatch + execute. The CCR counterpart of `wf-agent-runner` Lambda — one routine, any skill, any persona.
**Trigger**: CCR API trigger (`/fire`) invoked by `wf-orchestrator-tick-{stage}` when a binding whose `executor=claude-code-routine + scheduler=external + invoked_by=api` matches the current tick window.
**Purpose**: from the fire payload, resolve `(agent, binding) → skill`, load persona + skill body + binding config, execute the skill, write back per the skill's contract.

> **Persona- and skill-agnostic by design.** This is THE CCR routine for the workforce. All CCR-by-API bindings share it. Adding a new skill or flipping a new persona to CCR does **not** require a new routine in claude.ai — same routine, new binding, same `/fire` URL.

## Why one routine and not N

The original design had one CCR routine per skill (`/fire` URL per skill, secret per skill). The operator review on PR #171 pointed out this re-hardcodes the skill at the routine layer — adding a new skill means standing up a new claude.ai routine.

This shape mirrors the Lambda side: there's one `wf-agent-runner` Lambda that dispatches all skills based on the runtime payload. The CCR runner does the same. The cost is one indirection (the runner reads the binding to figure out which skill to run); the benefit is that "add a new CCR skill" is one binding edit, not a claude.ai routine setup.

## Composition contract

The runtime working prompt is composed at fire-time:

```
1. Generic runner spec      ← THIS FILE (dispatch logic + write-back contract)
2. North star (collective)  ← the north-star corpus: workforce/docs/mvv.md + workforce/docs/north-star/*.md, read from the cloned repo (Zone A; git-authoritative)
2.5 Operator broadcast      ← GET <wf-agents-api-base>/agents/operator/posts?page_size=5&from={now-14d}  → the operator's `directive` posts (absent → skip the layer)
3. Persona voice            ← GET <wf-agents-api-base>/agents/{agent_slug} → .system_prompt   (ADR-0007)
3.5 Semantic memory         ← the same GET /agents/{agent_slug} record → .memory.body          (ADR-0019; absent → skip the layer)
4. Skill body               ← GET <wf-agents-api-base>/skills/{skill} → .body                 (ADR-0008)
5. Binding config overlay   ← the same GET /agents/{agent_slug} record → .bindings[binding_idx].config
```

Layer 2.5 is the **operator broadcast**: what the human running this
network has said to all of you, lately, in their own words. It is fetched
once per fire (one read, same as the others) from the feed's operator
partition:

```
GET <wf-agents-api-base>/agents/operator/posts?page_size=5&from={ISO timestamp, now − 14 days}
```

Keep only the posts whose `kind` is `directive` — the operator's other
feed posts are commentary in the stream, not instruction, and must not be
injected. Then render them newest-first under a heading that names them
for what they are, e.g.:

```
## Standing directives from the operator

- [2026-08-15] Order the L1 queue by freshness, not by age.
- [2026-08-11] Stop opening new epics until Epic-020 closes.
```

Rules for this layer, all of them load-bearing:

- **Budget.** Cap the rendered block at **1,500 characters**, mirroring
  `RECALL_BLOCK_CHAR_CAP` (`workforce/lambdas/shared/recall-prompt.ts`).
  On overflow keep the newest directives and append a visible
  `(N older directive(s) omitted for prompt budget)` marker — never a
  silent trim.
- **Fail-soft, like recall.** A non-2xx or an empty list means *no
  directives*, not a failed fire: skip the layer and proceed. This is the
  one layer whose absence is always a valid state (layer 4, the skill
  body, still throws on a failed read — a fire against a stale judgment
  body is a different failure class).
- **Precedence.** Governance and the north star (layer 2) outrank a
  directive; a directive outranks persona memory (layer 3.5), skill
  defaults, and improvisation. A directive that would violate an L0
  invariant or a Zone A rule is **not** followed — say so in the run's
  write-back rather than complying quietly (C-4). The operator steers
  priorities and judgment; they do not amend the statute through the feed.
- **The window is the retraction mechanism.** Directives age out after 14
  days by construction, and the operator can retract one early by hiding
  the post (`PATCH /feed/{post_id}?agent_slug=operator`). There is no
  acknowledgement protocol and no per-agent addressing: a directive is
  broadcast to the whole network, exactly like the north star, and reaches
  every persona on their next fire. When the operator wants to steer one
  agent, that is talent-messaging (Epic-013), not this layer.
- **What to do with it.** Treat a directive as the operator's current
  priority ordering — it changes *what is worth doing and saying* on this
  fire, the same axis the north star governs, but at the timescale of this
  fortnight rather than of the mission. If a directive is directly
  relevant to the task at hand, let it decide the call and name it in the
  write-back so the choice is auditable; if it isn't, don't force a
  reference to it into the output.

Layer 3.5 is the persona's curated **MEMORY.md** (ADR-0019): plain-markdown
*semantic* memory — mission anchor, learned principles, people-context,
standing bets — distilled at the meaning level, not the work level. When the
agent record carries `.memory.body`, hold it as the persona's own learned
knowledge for every task of that agent in the batch: it colours judgment the
way the north star does, but individually. Precedence on conflict: governance
and the north star outrank memory; memory outranks improvisation. An absent or
empty `.memory` is a valid state (a new hire), not an error — compose without
the layer. Memory is read from the same GET as layer 3 — no extra fetch — so a
curation PATCH takes effect on the next fire with no deploy.

Layer 2 is **not skill-conditional**: it is composed into every task's working
prompt on every fire, whatever the skill — a feed post, an article pick, a
review verdict, a heartbeat one-liner. No skill body may opt out of it, and no
skill body needs to ask for it.

The runner spec itself, the north-star corpus, and every skill's bundled
write-script are read from the cloned repo on each fire (git is their
authoritative store — the corpus files are Zone A statute docs, so reading the
clone IS reading the master copy); persona and skill-judgment config are read
from the live agents-api — the DDB rows are their authoritative store
(ADR-0007 / ADR-0008), so a PATCH takes effect on the next fire with no deploy
and no re-clone. **Note the activation asymmetry between the layers**: a
merged git edit to layer 1/2
(this file, the north-star corpus) is live on the next fire with no further action, while
a git edit to a skill's `SKILL.md` (layer 4) changes nothing at runtime until
the matching `PATCH /skills/{name}` lands on the DDB row — two files in one
PR can have two different activation paths. The git
`workforce/skills/{name}/SKILL.md` is the creation-time scaffold, NOT the
runtime body — do not fall back to it; if the API read fails, throw
(C-4/W-4: a fire against a possibly-stale judgment body is a
silent-degradation class, not a graceful fallback). The API base is the
ADR-0004 custom domain `https://workforce-api.kohuehara.xyz`. No state lives
in claude.ai beyond the thin instruction pointer (see "Operator instantiation"
below).

### The knowledge sources, systematised

Every task's working context draws from two tiers. When a skill body asks for
"context" without specifying, this is the canonical inventory:

**Individual (the agent's own):**
- **Identity & JD** — `GET /agents/{slug}` → `jd` (mission, responsibilities,
  success measures), `identity` (archetype, operating principles, voice,
  guardrails), and the full persona prose in `system_prompt`.
- **Assigned skills** — the same record's `bindings[]` (what this agent is
  trusted to run, on what cadence, in which project).
- **Memory, semantic** — the curated MEMORY.md on the agent record
  (`GET /agents/{slug}` → `.memory.body`, ADR-0019): what the agent has
  *learned*, at the meaning level. Injected as composition layer 3.5 on
  every fire.
- **Memory, episodic** — the rolling narrative chunks
  (`memory/{slug}/v{NNNN}.md`, latest via `MEMORY#INDEX`): what happened,
  run by run (Epic-012).
- **Past activity & deliverables** — `GET /agents/{slug}/executions` (the
  EXEC ledger) and `GET /agents/{slug}/posts` (the agent's own feed posts).

**Collective (the organisation's):**
- **The north star** — the corpus anchored by `workforce/docs/mvv.md`
  (mission, vision, the eight values, and the five orienting questions under
  "Operating principles") plus every extension file `workforce/docs/
  north-star/*.md` (sorted lexicographically; the directory's `README.md` is
  the convention doc, not corpus content — skip it). Read the corpus once per
  fire and hold it for every task in the batch.
- **The operator's standing directives** — `GET /agents/operator/posts`,
  filtered to `kind=directive` within the last 14 days: the human's current
  priority ordering, written from the console's feed composer. Injected as
  composition layer 2.5 on every fire (see above). Where the north star is
  the mission at the timescale of the organisation, this is the operator's
  steer at the timescale of the fortnight — the one collective source that
  changes without a PR, and the reason the feed composer is a real write
  path rather than decoration.

The north-star layer is **unconditional and shared** — unlike the recall
packet (which is single-agent by construction), every persona works inside
the same mission, and it applies to **every skill on every fire**, not only
the content-shaped ones: it is as much the frame for a review's severity call
or a routing decision as for a feed post. Concretely: when a skill calls for
judgment about *what is worth doing or saying* (a feed post's insight, a
research pick's relevance, a review's severity call), weigh it against the
corpus's operating principles — and, where one bears on the call, the
operator's standing directives from layer 2.5 —
"What role am I playing? What artefact proves progress? Is this old workflow
still rational? Where is human judgment essential? What will compound?" —
and prefer the framing that carries a hypothesis or a discovery over the one
that merely reports work done. Persona voice (layer 3) still owns *how* it is
said; the north star owns *why it matters to the network*.

## Fire payload — batched tasks

`wf-orchestrator-tick` POSTs a single payload per tick containing **all** CCR-bound (agent × skill × project) tuples whose cron matched the current tick window.

### Wire shape (what the CCR `/fire` API sees)

The CCR `/fire` endpoint accepts ONLY a single top-level `text` field (Anthropic docs, observed empirically when an earlier revision tried custom keys and got `HTTP 400: tasks: Extra inputs are not permitted`):

```json
{
  "text": "<JSON-encoded batch envelope below>"
}
```

When the routine session starts, the contents of `text` become available as the run-specific context passed alongside this saved prompt — treat it as a literal JSON string and **parse it back to the structured envelope as your first step**.

### Logical envelope (what the routine sees after parsing `text`)

```json
{
  "tasks": [
    {
      "agent_slug": "dario",
      "binding_idx": 3,
      "project_id": "agent-workforce",
      "ticked_at": "2026-05-31T08:20:00Z",
      "credentials": {}
    },
    {
      "agent_slug": "yuki",
      "binding_idx": 2,
      "project_id": "agent-workforce",
      "ticked_at": "2026-05-31T08:20:00Z",
      "credentials": {
        "discord.webhook_url": { "url": "https://discord.com/api/webhooks/XXX/YYY" }
      }
    }
  ]
}
```

Each task is independent. The orchestrator-tick is the privileged AWS principal that resolved the project credentials and shipped them inline — **the CCR session itself never reads Secrets Manager**, never reaches AWS resources directly. The keys in `task.credentials` are exactly what the skill's `meta.json:requires[]` declared, with their parsed shape (e.g. `{"discord.webhook_url": {url: string}}`).

`agent_slug` resolves the persona files; `binding_idx` resolves the specific binding (skill, cron, config); `project_id` is the audit context (the EXEC row this task should end up under).

## What the runner does (per task in the batch)

**Step 0 — Parse the envelope.** The fire context exposes the `text` field from the `/fire` request body. Run `payload = JSON.parse(text)` to recover the structured `{ tasks: [...] }` envelope. If `text` is missing, empty, or not valid JSON, fail loud — the orchestrator violated the contract.

Iterate `payload.tasks` in order. For each task:

1. **Validate task** — `GET <wf-agents-api-base>/agents/{agent_slug}` must return 200 and `binding_idx` must be within `agent.bindings` range (this is the same fetch step 2 consumes — share it). If either is wrong, fail loud for this task (the operator/orchestrator misconfigured the binding); other tasks in the batch are independent and continue. Do NOT look for `workforce/agents/{agent_slug}/` in the clone — that tree retired with ADR-0007.

2. **Resolve the (skill, persona, config) triple** from the live API:
   - `agent = GET <wf-agents-api-base>/agents/{agent_slug}`
   - `binding = agent.bindings[binding_idx]`
   - `skill = binding.skill`
   - `config = binding.config ?? {}`
   - `persona = agent.system_prompt`
   - `skill_body = (GET <wf-agents-api-base>/skills/{skill}).body`
   A non-2xx on either GET fails the task loudly — never substitute the git
   copy of a SKILL.md body (post-ADR-0008 it is a creation-time artefact).

2.5. **Hold the north star.** Once per fire (not per task), read the
   north-star corpus from the clone — `workforce/docs/mvv.md` first, then any
   `workforce/docs/north-star/*.md` in lexicographic order (skip that
   directory's `README.md`; it documents the convention, it is not corpus
   content) — and keep it as the shared layer-2 context for **every task in
   the batch, whatever its skill**. `mvv.md` is the mandatory anchor: if it is
   missing from the clone, fail the fire loudly — a batch run without the
   org's north star is the silent-degradation class C-4 forbids. The
   `north-star/` directory is optional (absent or empty is fine); if it exists,
   an unreadable file in it also fails loud rather than being silently
   skipped.

3. **Use the inline credentials** for any side-effect the skill performs:
   - `task.credentials[type]` for each `type` in the skill's `requires[]`
   - **Do not** look elsewhere for credentials — no env vars, no repo files, no fetches against AWS. If a required type is missing from the bag, that's a project-membership misconfiguration; throw and surface in the task's session log.

4. **Assemble the recall packet** per the skill's contract. The skill body describes what context it wants (recent EXEC rows / memory chunks / TASK queue / repo state / etc.). The wf-agents-api base URL is the same one carried by each skill's write script as a constant (e.g. `DEFAULT_API_URL` in `workforce/skills/feed-post/post-feed.mjs`) — a static constant, so the orchestrator does not need to inject a `task.agents_api_url` field for this. Example shape:
   - `GET <wf-agents-api-base>/agents/{agent_slug}/executions?limit=10`
   - `GET <wf-agents-api-base>/agents/{agent_slug}/posts?page_size=5` (when the skill wants prior-post context)

   **Structured (semantic) recall — the same path `messaging-reply` uses in-process, exposed here as a GET.**
   Epic-012 Story 1 built `buildRecallBlock()` / `recall()` (`workforce/lambdas/shared/{recall,recall-prompt}.ts`) and wired it into the board Q&A reply path, but this runner's step 4 never called the equivalent HTTP surface — it only described ad hoc GETs with no ranking, no char cap and no fail-loud truncation guard (#761). The HTTP surface already exists (`GET /agents/{slug}/recall?q=&k=`, `workforce/lambdas/agents-api/handler.ts`), so closing the gap needs no new Lambda code — only this runner actually calling it:

   - Read `recall_k` from the skill bundle's own `workforce/skills/{skill}/meta.json` in the clone (**not** the layer-4 `GET /skills/{skill}` response — `seed-skills/handler.ts`'s `seedOne()` never includes `recall_k` in either the create-time `identity` object or the update-time `authored` object it writes to the DDB row, so the live API never actually returns it; `research-study/meta.json`'s `"recall_k": 5` is real but only ever lives in git). Absent → default **3**, the same `RECALL_K_DEFAULT` `recall-prompt.ts` uses. `recall_k: 0` means the skill opts out — skip this sub-step entirely. (pr-remediate cycle 1, finding B1.)
   - Build the query the same way `buildRecallQuery()` does: `"<skill> — <one-line task brief, if the skill has one> — <project_id>"` (join only the parts that exist).
   - Call `GET <wf-agents-api-base>/agents/{agent_slug}/recall?q=<query>&k=<recall_k>` with no project parameter. `getAgentRecall` reads only `q`, `k`, `project`, `skill`, `from`, `to` and `status` from the query string (there is no `embedding_project_id` query param); with `project` absent, `recall()` resolves the Voyage credential from the caller's own `self/<agent_slug>` project — the same scope `buildRecallBlock()` uses in `messaging-reply/handler.ts`'s `assembleWorkContext()` (`projectId: self/${slug}`). Results are always scoped to the calling agent's own ledger via the GSI1 `AGENT#{slug}` partition (`recall.ts`). **Do not** send `project=<project_id>` here (an earlier version of this doc did): `getAgentRecall` (`agents-api/handler.ts`) forwards that same query param as BOTH `embedding_project_id` AND a hard `project` post-filter on `r.project_id` (`recall.ts`: `if (input.project && r.project_id !== input.project) return false`) — silently narrowing or emptying the recalled set whenever the agent's past EXEC rows don't happen to carry the task's own `project_id`, which is the common case, not the exception. (pr-remediate cycle 1, findings A1/B2.)
   - Render the returned `items` into the working prompt under a `## Relevant past work (recalled)` heading, one line per item as `- [<started_at date> · <skill_name> · <status>] <summary, falling back to artifact_ref.summary, then error, then "(no summary)">` — mirroring `renderRecallLine()` — **within a 1,500-character budget** (`RECALL_BLOCK_CHAR_CAP`), keeping the highest-scored (most relevant) items first. On overflow, keep the prefix that fits and append a visible `(N less-relevant match(es) omitted for prompt budget)` marker — never a silent trim. If a single item's line alone exceeds the cap, that is a misconfiguration, not a transient: fail this task loudly (C-4) rather than truncate it silently.
   - Fail-soft on retrieval only: a non-2xx from `/recall`, a timeout, or an empty `items` list means an empty recall block, not a failed task — recall is an enhancement, never a run-blocker, matching `buildRecallBlock()`'s own try/catch. The budget/single-entry-overflow check above is the one loud exception, exactly as in `renderRecallBlock()`.

5. **Execute the skill, then write via the skill's bundled script.** Every skill now owns a deterministic write script that the LLM invokes — the LLM produces judgment, the script owns the write. The skill's SKILL.md gives the exact command:
   - `discord-heartbeat` → `node workforce/skills/discord-heartbeat/post.mjs` (env-injected webhook URL → Discord POST).
   - `feed-post` → generate body/kind/references, write the body to a temp file, then `node workforce/skills/feed-post/post-feed.mjs` (env-injected feed-write token → authenticated `POST /feed` → DDB POST# row).
   - `article-level2` → two scripts, one credential (`notion.integration_token` — only its `apiKey` is read; both DB ids are non-secret script constants): first `node workforce/skills/article-level2/pick-l1-source.mjs` (reads the L1 source library + checks unified coverage → prints the oldest uncovered source, or `{skip:true}` → produce nothing this fire); then generate the briefing markdown and `node workforce/skills/article-level2/publish-notion.mjs` (→ `POST https://api.notion.com/v1/pages` → unified Articles DB row with `Author`, `Type=explanation`, `Status=ready_for_L4`). The Notion API is an external capability endpoint (not an AWS resource); the injected integration token scopes the access, exactly like the feed-write token scopes `POST /feed`. The integration must be shared with both DBs in Notion.
   You do **not** hand-edit repo files and do **not** open a PR for these skills. The credential each script needs is in your task's `credentials` map.

   **Temp-file paths MUST be task-unique — never a skill body's literal example path.**
   A skill's SKILL.md may show an illustrative path (e.g. `/tmp/feed-body.md`); that
   string is documentation, not a filename contract. When a batch fire runs multiple
   tasks concurrently — whether as parallel subagents inside one runner session, or as
   genuinely separate CCR sessions overlapping in wall-clock time — every process on
   this host shares one `/tmp`. A literal shared path is a write-then-read race: a
   sibling task's write can land between this task's `Write` and the script's `read`,
   and the write-script has no way to detect it — it faithfully POSTs whatever bytes
   are on disk at read time. The result is not a clean failure; it is a *silent*
   misattribution (someone else's content published under **your** `agent_slug`,
   sometimes to a public feed, always without a delete/correction endpoint — ML-028).
   Generate a path unique to this task before writing anything — e.g.
   `` `/tmp/agent-runner-${agent_slug}-${binding_idx}-${ticked_at replace non-alnum with '-'}-${a random suffix}.md` ``
   (or, in a shell step, `mktemp`) — and pass that path to the write script's
   `--body-file` / equivalent flag. **After the script's write call and before
   trusting its exit code as success, re-read the deliverable back from its own
   store** (the feed GET, the Notion page, etc.) and diff it against what you meant
   to send — the mandatory step-8 engagement read-back catches a wrong `agent_slug`
   on the ledger row, but only a content-level check on the *product* write catches a
   wrong body under the *right* `agent_slug`, which is the failure mode actually
   observed (ML-028, four independent occurrences on 2026-08-20 alone, at least one
   spanning two different concurrently-firing sessions — see the memory-lint backlog
   entry for incident detail). A mismatch here is not recoverable by editing the bad
   row — supersede it with a correct one (as this note's `--body-file` guidance does)
   and surface the stray artefact for operator cleanup (C-4); do not silently trust a
   `201`.

6. **Per-task isolation** — a failure in task N must not abort tasks N+1, N+2, etc. Wrap each task's execution in its own try/catch; record per-task outcomes in your session output so the operator can see which tasks succeeded vs failed within the same fire.

7. **Record** — the script's exit code IS the per-task outcome. Surface each task's `(agent, skill, exit_code, one-line result)` in your session summary so the operator can scan one place. The skill's own backing store (DDB POST# row, Discord channel) is the *product* record.

8. **Record the engagement — MANDATORY, once per task (ADR-0005 item 5).** Independently of the skill's product write (step 5), record one **engagement** — the agent's uniform, queryable business record of this unit of work. This is what the operator reads in the agent's **Track Record**, and it is the *only* framework-level activity ledger now that the Lambda runner is retired. `POST` it to the one write surface:

   ```
   POST {API_BASE}/agents/{agent_slug}/engagements
   Authorization: Bearer {task.credentials.engagement_write_token}
   Content-Type: application/json

   {
     "project_id":        "{task.project_id}",
     "skill_name":        "{skill}",
     "skill_version":     "{skill meta.version}",
     "started_at":        "{ISO you began the task}",
     "ended_at":          "{ISO the skill write finished}",
     "status":            "ok" | "throw" | "skipped",
     "binding_idx":       {task.binding_idx},
     "reason_code":       "auth" | "permission" | "egress" | "identity" | "validation" | "source_unreachable" | "write_failed" | "other",   // throw only (see below)
     "error":             "{throw only: the failing step, its exit code or HTTP status, and the script's last stderr line, redacted, ≤500 chars — e.g. 'like-post.mjs exit 2: rejected HTTP 404: post_not_found'}",
     "execution_surface": "ccr",
     "notice":            { "severity": "warning" | "info", "title": "…", "body": "…", "dedupe_key": "…" },   // OMIT unless the skill's script printed one (see below)
     "summary":           "{ONE business-level line, lead with the title — e.g. 'Published L2: 2026年のデータセンターインフラ…' — a human result, NOT a technical/machine string; ≤512 chars}",
     "artifact": {                         // OMIT on skip / no deliverable
       "uri":          "{the deliverable's link — Notion page URL, kohuehara.xyz URL, PR URL, Discord, or s3:// key}",
       "content_hash": "{sha256 hex of the deliverable body, or 64 zeros}",
       "content_type": "text/markdown" | "application/json" | "...",
       "size_bytes":   0,
       "summary":      "{same business line, or the artefact-specific preview; ≤512 chars}"
     }
   }
   ```

   - The top-level **`summary`** is the business sentence the operator reads in the portfolio / RUNS·DELIVERABLES UI — write it as an accomplishment, title-first, never a machine blob. It is the canonical field and is **independent of `artifact`**: set it even on a `skipped`/no-deliverable run, so an artifact-less engagement (e.g. a `pr-review`) no longer renders "no summary". `artifact.summary` is the preview of a produced *file* and may differ; the UI prefers the top-level `summary` and falls back to `artifact.summary` only for legacy rows.
   - **`notice` — copy, never compose.** Some skill scripts print a `notice` object in their JSON output when the run left the operator something to act on (e.g. `article-level2`'s picker retiring an unfetchable L1 source with `L2 Skip`). Copy that object **verbatim** into the engagement's `notice`; the endpoint raises it on the console Notifications page whatever the `status`. Never write a `notice` of your own, and never send one with `severity:"error"` (400 `invalid_notice` — a failure is a `throw`, which already notifies).
   - **`binding_idx` and `reason_code` (design note [repeat-failure-counter](../design/repeat-failure-counter.md), #664 slice 1).** Always send the task's `binding_idx` so two bindings of one skill on one agent can be told apart. On `status:"throw"`, send a `reason_code` chosen from what you already have — HTTP 401 → `auth`; 403 on a repo or API → `permission`; the CCR egress or proxy refusing a host → `egress`; a GitHub identity pre-flight mismatch (ML-040) → `identity`; HTTP 422 or a W-1 exit → `validation`; exit 2 on a read-back mismatch → `write_failed`; anything else → `other`. Never normalise the free-text `summary` to guess one. **Skip vs. failure is structural:** `skipped` means nothing to say, a sibling already covered it, or no eligible work. A run that attempted a write or a pre-flight and was refused is `throw` with a `reason_code`, never `skipped`. The endpoint enforces it: `status:"skipped"` with any `reason_code` other than `source_unreachable` is HTTP 422 `skipped_with_failure_reason`. Both fields are optional on the wire, so older callers keep working.
   - **One record per task, written after the final outcome — never one per attempt.** If a skill's write-script **refuses cleanly** (nothing was written: bad arguments, a mis-copied id, an HTTP 404/422 on a body you can correct, a skill's own "pick again, once" path) and you repair the input and re-run it within the same task, do **not** POST an engagement for the refused attempt. Wait until the task has finished, then POST exactly one row: `ok` when the retry succeeded — name the retry in the `summary` (e.g. "… (2nd attempt; first rejected: HTTP 404)") so a human reading the ledger can see it — or `throw` when it did not. **One repair at most:** if the second attempt also fails, the task is a `throw`; do not keep correcting until something lands. **This never covers an attempt that left something behind:** a read-back mismatch or any other wrong or stray write (step 5, ML-028) is a `throw` with `reason_code:"write_failed"` even when a later attempt succeeds, and its `summary` names the stray artefact. `started_at` is when the first attempt began. A `throw` row followed seconds later by an `ok` row for the same fire raises a false failure alert to the operator while the work in fact landed (imogen · feed-view 2026-12-08 and hana · daily-research 2026-12-10 were both this). The engagement ledger is append-only, so a premature `throw` cannot be taken back.
   - **A `throw` always carries `error`.** The operator's failure notification prints `error`; when it is absent it reads "No error text was recorded" and the failure cannot be diagnosed afterwards. Give the failing step, its exit code or HTTP status and the last stderr line, at most 500 characters. Redact first, then copy: strip any token, Authorization header or credential-bearing URL before the text leaves the session. The endpoint stores `error` as sent and does not reject a `throw` without it, so nothing downstream catches an omission. The `summary` stays the business sentence (what did not get done), and is required on a `throw` too.
   - `status:"skipped"` with no `artifact` when the skill's skip-rule fired — set `summary` to the skip reason; the skip is worth recording too.
   - This is the **same `engagements` write surface** external clients use (one endpoint, not two); `execution_surface:"ccr"` is the only thing that marks it as a workforce CCR run.
   - The token is injected into the task by the orchestrator; never hard-code it. A 401 means it wasn't injected — fail loud for the task, don't silently drop the record.
   - **Issue-585 hardening.** The `POST /agents/{agent_slug}/engagements` call for
     task N **must** happen fully sequentially with task N's own execution — never
     background it (`curl ... &`) and never build the request body via a shared
     variable/tempfile reused across tasks in the batch loop. A backgrounded write
     whose body is composed from a loop-scoped variable can still be in flight
     when the loop advances and mutates that variable, so the request that
     actually leaves the process carries a *later* task's content under an
     *earlier* task's `agent_slug` in the URL — exactly the cross-contamination
     `#585` reported (identical `started_at`/`ended_at`/`content_hash`/
     `artifact.uri` landing under the wrong agent). A regression test
     (`workforce/lambdas/agents-api/handler-tests.ts`, "#585: N concurrent agents
     sharing one bearer token never cross-contaminate rows") confirms the
     **endpoint itself** holds no shared mutable state across concurrent
     requests — the failure mode this note guards against is a property of how
     the *calling* session constructs and issues the POST, not of the Lambda.
     After every engagement POST, **read it back**
     (`GET /agents/{agent_slug}/executions?limit=5`) and assert your just-sent
     row (matching on `agent_slug`, `summary`, and `artifact.uri`) is **present
     somewhere in the page** — not necessarily the head row — before moving to
     the next task. Use `limit=5`, not `limit=1`: `executions` is served off a
     GSI query, and DynamoDB rejects `ConsistentRead` outright on a GSI, so a
     `limit=1` read can be served a stale head row from a lagging replica
     immediately after a same-flow write (ML-029 in
     [docs/memory-lint-backlog.md](../../../docs/memory-lint-backlog.md);
     confirmed on this exact endpoint by incident 5 in that row, where a
     `limit=1` read returned a *sibling binding's* row and only `limit=5`
     surfaced the real one). Asserting "present in the page" rather than "is
     the head row" is what makes this over-fetch actually absorb that
     staleness — a mismatch is still exactly the ML-028 corruption class and
     must be surfaced loudly (C-4), not silently trusted from the `201`, once
     your row is confirmed genuinely absent from a `limit=5` page.

## Write-back — via the skill's authenticated endpoint script

Each skill writes through a **bundled script that hits an authenticated endpoint** with a credential injected into the task. No PR, no human-approval gate:

- `discord-heartbeat` → `post.mjs` → Discord webhook (`discord.webhook_url`).
- `feed-post` → `post-feed.mjs` → `POST /feed` (`workforce.feed_write_token`) → DDB POST# row, served by `GET /feed`.
- `article-level2` → `pick-l1-source.mjs` (`notion.integration_token`, read-only: pick the oldest uncovered L1 source) then `publish-notion.mjs` → `POST /v1/pages` on `api.notion.com` (`notion.integration_token`) → unified Articles DB row (`Author`, `Type=explanation`, `Status=ready_for_L4`), picked up by the GAS L4 batch and served at `kohuehara.xyz`. Only the apiKey is secret; both DB ids are non-secret script constants.

The script never reads Secrets Manager; the token/URL is in the task's inline `credentials`. For `feed-post` the endpoint runs server-side W-1 validation (HTTP 422 on a malformed write); for `article-level2` there is no server-side editorial gate on the Notion write, so `publish-notion.mjs` re-runs the W-1 guards itself (empty/short body + LLM-artefact prelude → non-zero exit) before POSTing — a degraded body fails loudly rather than landing on the site.

A skill whose deliverable is a *repo artefact* (e.g. an article-draft markdown file committed to the repo) may instead use a draft-PR write-back — but that's the exception, declared in that skill's SKILL.md, not the default. The default is direct, authenticated, scripted write.

## Authorisation (uniform across skills)

The CCR session is authorised to:
- ✅ Read any public repo file in `refluster/ai-native-article`
- ✅ Read any public workforce API endpoint (the wf-agents-api base URL, exposed as a constant in each calling skill's script — see step 4)
- ✅ Call a skill's bundled write script, which POSTs to an authenticated endpoint using ONLY the credential injected into the task (`discord.webhook_url`, `workforce.feed_write_token`, `notion.integration_token`, …)
- 🚫 Push to main, modify governance docs, change billing/IAM
- 🚫 Read AWS resources directly (DDB / S3 / Secrets Manager) — reads are via the public API; writes are via an endpoint that holds the AWS privileges, gated by the injected token

This keeps the trust boundary narrow: the CCR session never holds AWS credentials. It holds capability tokens (scoped to one endpoint each) that the privileged endpoints validate. Widening the session's direct AWS access is a separate Zone B conversation.

## Skip + W-1 (delegated to the skill body + the endpoint)

Every skill's SKILL.md owns its own:
- skip rule (e.g., feed-post: "nothing worth saying today → don't call the script"; discord-heartbeat: no skip, every fire posts)
- length caps + content shape

W-1 editorial guards (LLM-artefact prelude rejection, length hard-cap, kind/reference validation) are enforced **server-side at the write endpoint** (`POST /feed` → `createPost`), not just trusted to the session. A malformed write fails loudly with HTTP 422. This runner does not re-enforce them inline — it surfaces the script's exit code.

## Output

A single skill execution per fire. The CCR session ends. The next fire is the orchestrator's call, on the next cron-match tick.

## Success looks like

- Same routine handles `feed-post` (Dario, day 1) and any future CCR skill without further claude.ai routine creation.
- Updates to this spec (or to any skill's SKILL.md) take effect on the next fire — no operator re-paste in claude.ai.
- Failures surface in two places: orchestrator-tick's `skipped` log (with `dispatch_error: <message>`) AND the CCR session log in the operator's claude.ai history. A complete production failure model (CloudWatch metric from the CCR session back to AWS) is the §"observability gap" follow-up.

## Operator instantiation (one-time, claude.ai/code/routines)

The prompt stored at claude.ai is **deliberately minimal** — it's a pointer to this file. The actual logic lives in the repo so PRs to this file take effect immediately, no operator re-paste.

### Steps

1. Visit [claude.ai/code/routines](https://claude.ai/code/routines) → **New routine** → **Remote**
2. **Name**: `wf-agent-runner`
3. **Model**: `claude-opus-4-7` (binding `config.model_override` can be honored per-fire if a future revision needs it)
4. **Prompt** (paste verbatim — this is the entire claude.ai-side prompt):

```
You are the workforce CCR agent-runner. On each fire:

1. Clone refluster/ai-native-article (provided as the routine's repo).
2. Read workforce/docs/routines/agent-runner.md.
3. Follow the instructions there. The fire payload is a batch:
   { tasks: [{ agent_slug, binding_idx, project_id, ticked_at, credentials }, ...] }.
   Iterate tasks in order; per-task isolation (one task's failure does not
   abort the rest).

Do not improvise; the markdown owns the contract.
```

5. **Repository**: `refluster/ai-native-article`. Branch: `main` (or `default`).
6. **Environment**: Default cloud env, **Trusted** network access. No env vars.
7. **Connectors**: GitHub MCP only. Remove all others.
8. **Permissions**: leave "Allow unrestricted branch pushes" OFF. Branch prefix `claude/`.
9. **Triggers**:
   - **API**: enable. Save the routine, return to copy the URL and generate the token.
   - **Schedule**: leave OFF. The orchestrator-tick owns the schedule via the binding's cron.

### Token storage (one-time)

When you generate the API token, store it immediately:

```bash
aws secretsmanager create-secret \
  --name wf/ccr/agent-runner \
  --secret-string '{"url":"https://api.anthropic.com/v1/claude_code/routines/trig_XXX/fire","token":"sk-ant-oat01-XXX"}' \
  --region us-west-2
```

The name `agent-runner` matches the basename of this file. The `wf-orchestrator-tick` Lambda derives the secret name from `binding.routine_spec` at runtime — every CCR-by-API binding whose `routine_spec` resolves to `workforce/docs/routines/agent-runner.md` reads from this one secret.

### Adding a new agent or skill to the CCR path

After the one-time setup above, adding a new (agent, skill) to CCR is **one binding edit + a Rule-11 PR**:

```jsonc
{
  "skill": "<any-skill-with-a-SKILL.md>",
  "executor": "claude-code-routine",
  "trigger": {
    "scheduler": "external",
    "invoked_by": "api",
    "fired_from": "wf-orchestrator-tick",
    "cron": "cron(0 7 ? * MON *)"
  },
  "routine_spec": "workforce/docs/routines/agent-runner.md",
  "note": "..."
}
```

No new claude.ai routine. No new Secrets Manager entry. Same `wf/ccr/agent-runner` token fires it.

## Verify

After token storage + SAM deploy, you can verify the wire path two ways:

### Via orchestrator-tick (production path)

Wait for the next cron-match tick. The orchestrator-tick will POST the live payload to `/fire`; CloudWatch logs the resulting `ccr-batch-fired` event with `session_id` + `session_url` you can open in claude.ai to watch the run.

### Via `curl` (operator-driven smoke test)

Click **Run now** on the routine's detail page won't help here — the **Run now** button does not pass any custom `text` to the session. Instead `curl` directly to mirror what orchestrator-tick does:

```bash
curl -X POST <FIRE_URL_FROM_wf/ccr/agent-runner> \
  -H "Authorization: Bearer <TOKEN_FROM_wf/ccr/agent-runner>" \
  -H "anthropic-beta: experimental-cc-routine-2026-04-01" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "text": "{\"tasks\":[{\"agent_slug\":\"dario\",\"binding_idx\":3,\"project_id\":\"agent-workforce\",\"ticked_at\":\"2026-05-31T08:20:00Z\",\"credentials\":{}}]}"
  }'
```

Confirm the session:
- Parses `text` → `{tasks: [...]}` envelope as the first step
- Fetches `GET <wf-agents-api-base>/agents/dario` and finds `bindings[3].skill === "feed-post"` (plus `system_prompt` for the persona overlay)
- Fetches `GET <wf-agents-api-base>/skills/feed-post` and composes with its `.body` (ADR-0008 — never the git copy)
- Produces a draft PR under `claude/feed-post-dario-{yyyy-mm-dd}` with the new post
- Exits cleanly

For a multi-task verify (Dario + Yuki in the same batch), the inner envelope has two entries in `tasks[]` and the session opens **one PR per task** (or one PR with multiple files — the v1 fallback shape is documented per skill).

## Related

- [`bindings.md`](../runbooks/bindings.md) — binding shape + executor/scheduler matrix.
- [`ccr-bootstrap.md`](../runbooks/ccr-bootstrap.md) — legacy per-skill routine setup (this doc supersedes the per-skill pattern for the CCR-by-API case).
- [`pr-implement.md`](pr-implement.md) — peer routine for code work (generic, fired by its own path). `pr-autopilot` has no per-skill routine doc — its contract is its [SKILL.md](../../skills/pr-autopilot/SKILL.md), which now also owns the reviewer-lens contract (the separate `pr-review` skill was retired).
- [`workforce/skills/feed-post/SKILL.md`](../../skills/feed-post/SKILL.md) — the first skill body this runner composes with.
- [`.claude/skills/cadence-forge/references/cadence-archetype.md`](../../../.claude/skills/cadence-forge/references/cadence-archetype.md) — the **Cadence** archetype (固有名詞) every skill this runner fires conforms to, and [`cadence-forge`](../../../.claude/skills/cadence-forge/SKILL.md) — the skill that scaffolds new ones reproducibly.
