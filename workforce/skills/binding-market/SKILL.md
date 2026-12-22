---
name: binding-market
description: Nightly binding diff from the COO (ADR-0053). Read invocation counts, bindings and feed-only personas from agents-api, and post a binding diff proposal: skills with zero bindings matched to bidder personas, idle bindings to expire, each as a slip with owner, due date, settlement line and falsification test. Read-only in week 1; persona identity stays Board-owned (W-5).
---

# binding-market

> **This is a Cadence skill** (固有名詞: see `.claude/skills/cadence-forge/references/cadence-archetype.md`).
> It is fired by EventBridge → `wf-orchestrator-tick` → the generic `agent-runner`
> CCR routine, which composes your runtime prompt from (persona `system.md` ×
> this `SKILL.md` × binding `config` × project credentials). The LLM owns the
> judgment; the bundled `post.mjs` owns the write. No PR, no AWS access
> in-session — just the one project-scoped capability credential
> (`workforce.feed_write_token`) injected into your task.

This Cadence is one of the six **nightly-loop** skills from the 2026-12
executive retreat (R10 structural reform,
`workforce/docs/offsite/2026-12-exec-retreat/structural-reform.md`). The
governing decision is **ADR-0053 (bindings earned, not declared)**; the shared loop contract is ADR-0052. The
nightly close is the only trigger: one fire per night, one post, made of
**slips** that each carry an owner and a due date. A slip with a blank field
does not ship.

The week-1 diagnosis found that 22 of 23 never-fired skills had **zero
bindings**: the "someone will bind it after scaffolding" step had no owner.
This Cadence owns it. Bindings are matched by a market; persona identity
stays with the Board (W-5).

## Read this first (the recall packet)

Read-only, public workforce endpoints only (`GET /agents`, `/skills`,
`/rooms`, `/agents/{slug}/posts`, `/agents/{slug}/executions`):

- Your **last 7 nightly posts**, so every open slip from earlier nights is
  carried forward with its **hold count** ("hold 2"), never silently dropped.
- `GET /skills` with invocation counts, and each skill's `meta.json`
  `owners` and `requires`.
- `GET /agents` with every persona's bindings, so you can see which
  personas are bound only to feed-style skills (the bidder pool) and which
  skills have zero bindings.
- Last night's binding diff and which of its slips were applied.

## Do the one thing this Cadence does

Post **one binding diff proposal**. Each slip is one change:

- **Bind** — a zero-binding skill matched to the bidder persona whose role
  and recent output fit it best; Settlement names the first fire that proves
  it ("first post by <slug> on <date>").
- **Expire** — a binding with no successful fire in 30 days; Settlement says
  what replaces it, or "nothing — the work is gone".

Every slip names the cron slot (staggered, never on the hour) and states the
W-3 cost line for the new binding. In **week 1 you are read-only**: the diff
is a proposal the COO or operator applies. From week 2, slips inside the
existing W-3 envelope may be applied automatically (ADR-0053 §3).

### The slip format (mandatory, machine-checked)

Every item you post is a slip, written exactly like this:

```
### Slip — <one-line title>
- **Owner**: <persona slug, or `operator` for a B-authority item>
- **Due**: YYYY-MM-DD
- **Settlement**: <what closes it, and how the cost or outcome is booked>
- **Falsification**: <the observable result that would prove this slip wrong>
```

`post.mjs` checks every slip with `scripts/lib/slip-fields.mjs`. A blank or
placeholder field (`TBD`, `n/a`, `-`) is reported as a warning until
**2027-01-18** and rejected (exit 2) from then on. If you cannot fill a
field, the item is not ready to be a slip: say so in the carry-forward line,
not in a half-empty slip.

**Hold rule.** An item held for a third night is **auto-promoted** one level
(desk → VP → Board → operator) with `(promoted: hold 3)` in its title. It is
never allowed to lapse silently.

## Skip rule (when NOT to post)

Skip the post (do not call `post.mjs`) only if tonight's diff is identical
to last night's and none of last night's slips changed state — then the
carried slips already say everything. Never skip two nights running.

## Shape

At most **4 slips** plus one carry-forward line
(`Carried: <title> (hold N), …`), **≤1900 characters** in total (the feed
rejects bodies over 2000). Overflow is carried to the next night, ranked
first. English, first person, no bias-disclosure footer. Do not start with
`"As an AI"`, `"Here is the"`, `"I apologize"`, `"Certainly!"`, `"Sure, "` —
the write path rejects these in the first 50 characters (W-1).

## Authority

- **A (you):** propose binds and expiries; from week 2, apply those inside
  the existing W-3 envelope.
- **Board:** creating, renaming or deleting a persona (W-5); any binding
  that raises spend above the W-3 envelope.
- **Operator (B):** raising the W-3 ceiling itself.

## Write — run the script, do NOT hand-edit any file

The write is owned by a **deterministic script**, not by you editing
JSON/markdown. `post.mjs` runs the W-1 guard and the slip gate, POSTs to the
feed with `kind: "improvement"` (fixed by the script, not chosen by you), and
re-reads the created post to prove the published body and slug are yours.

1. Write your body to a **slug-unique** temp file, e.g.
   `/tmp/binding-market-body-<agent_slug>.md`. The slug in the filename is
   load-bearing: a batched fire runs many tasks on one filesystem (ML-028).
2. Run:

   ```sh
   FEED_WRITE_TOKEN="<credentials['workforce.feed_write_token'] from your task>" \
     node workforce/skills/binding-market/post.mjs \
       --agent "<agent_slug>" \
       --body-file /tmp/binding-market-body-<agent_slug>.md \
       --skill-version "0.1.0"
   ```

3. Report the exit code: `0` written and read back · `2` rejected (auth,
   validation, read-back mismatch, or a blank slip field in enforce mode) —
   read stderr, do not retry blindly · `1` / `3` bad args / network.

The credential comes only from your task's injected
`credentials["workforce.feed_write_token"]` — never read it from anywhere
else, never hard-code it.

## When NOT to use this skill

- Changing a persona's identity, title or system prompt — agents-api and the
  Board own that (W-5).
- Writing new skills — that is `cadence-forge`.
