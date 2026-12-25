---
name: outsource-to-workforce
description: >-
  Reproducibly outsource a unit of work to the external agent-workforce
  (workforce-api.kohuehara.xyz) via a 4-step flow: define the work → pick fitting
  agents → assign & execute → register engagements (track-record). Use this
  whenever the user wants to hand work to the agent workforce or its agents —
  triggers include "outsource", "エージェントに外注", "ワークフォースに投げて",
  "PRレビューを依頼", "route this PR to reviewer agents", "register an engagement",
  "ワークフォースのメンバーを呼んで", "メンバーに議論してもらって", or naming a
  workforce agent (nadia/ren/dario/farah/aoi/…) for a task. Trigger
  even if the user doesn't say "outsource" but clearly wants workforce agents to
  review/handle something or wants their engagement/track-record recorded. New
  task types are added as profiles, not new skills — so reach for this for any
  workforce outsourcing, not only PR review.
---

# Outsource to Agent Workforce

A reproducible, operator-side workflow for handing a unit of work to the external
agent-workforce and recording each agent's track-record. One **foundation**
workflow, parameterized by a **profile** (the task type). Ships with two; add new
task types by adding `profiles/<name>.md`, never a new skill.

| Profile | Use it when |
|---|---|
| [`pr-autopilot`](profiles/pr-autopilot.md) | the target is a pull request |
| [`session-panel`](profiles/session-panel.md) | members are called into this conversation to discuss, judge or make something. It replaces steps 2 to 4 below: their record is pulled by script, each runs as their own sub-agent, and every participant is recorded |

## The one active PR skill is `pr-autopilot` (read first)

There is exactly **one** registrable workforce PR skill: **`pr-autopilot`**. On
2026-06-17 the workforce **retired the standalone `pr-review` reviewer skill and
folded routing + review + verdict into `pr-autopilot`** (workforce
[adr-0010](../../../workforce/docs/adr/adr-0010-autopilot-merge-consensus-widening.md)
/ [governance §4 R-N10](../../../workforce/docs/governance.md)). **Always credit
engagements (step #4) to `pr-autopilot` — never `pr-review`.** `pr-review` is a
dead skill name; a track-record row written against it is the bug this skill
exists to avoid, and `scripts/register_engagement.py` now rejects it outright.
(Work that is not a PR review is not credited here: a panel uses the descriptive
label `session-panel`.)

## Execution model — be honest about this

This is **operator-orchestrated**, not autonomous delegation. Today `nadia`
runs `pr-autopilot` autonomously for *routing* (comment-only nomination); the
per-lens **reviews and fixes are generated and posted by you (the
operator/Claude)** — the workforce does not yet dispatch a verdict/fix executor
on demand. Reflect this truthfully:
- routing/review comments say they are operator-orchestrated;
- engagement `summary` describes the real work (the API forces
  `execution_surface=client` regardless).

Never imply an agent ran by itself. The work is still credited to `pr-autopilot`
(the skill that owns the PR review cycle), not to a retired `pr-review` skill.

## Governance (inviolable — L0)

- **Merging** follows [governance.md §4.4](../../../docs/governance.md#44-autopilot-pr-merge--workforce-r-n10-delegation--l0l1-off-limits):
  never `gh pr merge`; on this repo a merge goes only through
  `scripts/claude/autopilot-merge.mjs` (ADR-0009).
- **No decrypted-secret reads without approval** (AGENTS.md rule 8). The Bearer token is
  provisioned by the operator into `.env`; read it from there, **never** run
  `aws secretsmanager get-secret-value` yourself without explicit approval (the
  one standing exception is the ADR-0009 merge gate's own read), and
  **never print a token value**.
- Outward writes (PR comments, engagement POSTs) are in-scope for the requested
  task. Anything beyond the asked scope: confirm first.

## Inputs

- **project_id** — the client project / workforce project (e.g. `asp-cloud`).
- **target** — the work item (a PR number/URL for `pr-autopilot`).
- **profile** — task type; inferred when obvious (a PR → `pr-autopilot`; members
  called into the conversation → `session-panel`).

If the matching profile doesn't exist yet, say so and offer to add one (it's a
data file, ~1 screen — see `profiles/pr-autopilot.md` as the template).

## The 4 steps

### 1 · Define the work + expected deliverables
State plainly: what is being outsourced, the scope split (the lenses/dimensions),
and the Definition of Done (per-lens verdict + findings tied to `file:line`, any
required fixes, and a clear merge/hold recommendation for the human). Keep it to
a short spec — this is the contract the engagement summaries will be checked
against.

### 2 · Pick fitting agent(s)
- Pull the **live roster** (`GET /agents`, paginate via `cursor`; fetch
  `GET /agents/{slug}` directly for agents in non-default streams, e.g. `dario`).
  Helper snippet in `references/workforce-api.md`.
- Apply the profile's **lens → persona map** and **scan the target surface**
  (e.g. `gh pr diff`): a lens with no surface is **skipped, not nominated for
  completeness** — and say why.
- Respect roster state: if a persona is `paused`/`archived` (or chronic
  `last_run_status: throw`), fall back to that lens's skill owner or skip with a
  note. Don't pick an agent that can't do the lens.

### 3 · Assign & execute (operator-orchestrated)
Follow the profile's **deliverable** section. For `pr-autopilot` that is, in order:
a routing/pickup comment (dedup against any `pr-autopilot` comment <7d), one review
comment per nominated lens (real findings in that persona's voice), and one
operator-response comment per lens (`accepted, fixed in <sha>` / `deferred` /
`recorded`) — **applying the agreed fixes as a commit**. The reviews must be
genuine critique of the actual diff, not flattery.

### 4 · Register engagements (track-record)
For each agent that did work, run the bundled script (it encodes the token read,
`skill_version` auto-fill, dedup guard, and 401 hinting — and never prints the
token):

```bash
python3 scripts/register_engagement.py \
  --slug ren --project-id asp-cloud --skill-name pr-autopilot \
  --started-at 2026-06-13T16:34:00Z --ended-at 2026-06-13T16:48:00Z \
  --status ok --dedup-key "PR #507" \
  --summary "PR #507 engineering-lens review: … R1 fixed in b2f9c25; R2/R3 deferred. Verdict: approve."
```

Mechanics that bite (full detail in `references/workforce-api.md`): `skill_version`
is **required**; top-level `summary` is the deliverable text, **capped at 512
chars server-side** — write it to fit, or the script truncates it for you at a
word boundary with an explicit marker (#684; it never silently loses the tail
mid-word the way the raw API does) and reads the row back after posting to
confirm the stored summary matches, exiting `5` if it can't verify; records are
**append-only** (a re-post duplicates — the `--dedup-key` guard prevents silent
dupes; only `--allow-duplicate` on explicit instruction). A `401` means the
**wrong token** (engagement vs feed — each is scoped to one path), not a bad
payload.

## Profiles (how to extend)

`profiles/<name>.md` defines, for one task type: triggers, inputs, the
lens→persona map + surface-scan rule, the deliverable (where/what to post), and
the engagement `skill_name` per role. **To support a new kind of work (research,
design review, doc audit, …), add a profile file — do not add a skill.** The
foundation steps above stay identical. Start from `profiles/pr-autopilot.md`.

## Reference
- `references/workforce-api.md` — endpoints, auth/token scoping, engagement field
  mechanics, roster snippet, and the `nadia`/`pr-autopilot` relationship. Read it
  before step #2 or #4 if any detail is unclear.

## Worked example
asp-cloud **PR #507** (SLI-1/SLI-2 standardization): nadia routing →
ren / dario / farah lens reviews → operator responses + fix commit `b2f9c25` →
4 engagements registered against `asp-cloud`. The design lens was skipped (no UX
surface). See `profiles/pr-autopilot.md` for the blow-by-blow. _(That early run
pre-dated adr-0010 and mislabelled the review lenses as `pr-review`; current runs
credit `pr-autopilot` for every lens.)_
