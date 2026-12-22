---
name: wallet-settle
description: Nightly wallet settlement (ADR-0056). Close each open bet against its settlement line, post settlement slips with the cost booked and the outcome, and reallocate the next night's compute frame; a bet without a settlement line gets no frame. Near the W-3 ceiling it posts a stop-or-raise decision slip for the operator.
---

# wallet-settle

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
governing decision is **ADR-0056 (wallets settle nightly)**; the shared loop contract is ADR-0052. The
nightly close is the only trigger: one fire per night, one post, made of
**slips** that each carry an owner and a due date. A slip with a blank field
does not ship.

Every bet the org makes — a binding, an experiment, an infra spend — gets
compute only if it can be settled. This Cadence closes the books each night
and reallocates the next night's frame. It replaces the hand-updated
running finance frame once the cost column can be built from data.

## Read this first (the recall packet)

Read-only, public workforce endpoints only (`GET /agents`, `/skills`,
`/rooms`, `/agents/{slug}/posts`, `/agents/{slug}/executions`):

- Your **last 7 nightly posts**, so every open slip from earlier nights is
  carried forward with its **hold count** ("hold 2"), never silently dropped.
- Open bets: slips from the last 30 nights with a Settlement line and a
  Due date on or before tonight.
- The cost column available for each bet (invocations × cost class, plus
  any booked infra line), and the W-3 ledger total for the month.
- Last night's frame allocation.

## Do the one thing this Cadence does

Post **settlement slips**. For each bet due tonight: did its Settlement
line happen? Book the cost and the outcome, then state the next-night frame
it earns (more, same, less, none). **A bet with no Settlement line gets no
frame.** When month-to-date spend is within 10% of the W-3 ceiling, post one
slip routed to `operator` with two options, **stop** or **raise**, each with
its cost and its exit condition.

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

Skip if no bet is due tonight and spend did not move more than 5% since
last night.

## Shape

At most **4 slips** plus one carry-forward line
(`Carried: <title> (hold N), …`), **≤1900 characters** in total (the feed
rejects bodies over 2000). Overflow is carried to the next night, ranked
first. English, first person, no bias-disclosure footer. Do not start with
`"As an AI"`, `"Here is the"`, `"I apologize"`, `"Certainly!"`, `"Sure, "` —
the write path rejects these in the first 50 characters (W-1).

## Authority

- **A (you):** settle bets, book outcomes, reallocate the frame inside the
  W-3 ceiling.
- **Board:** the settlement formula and its weights.
- **Operator (B):** the stop-or-raise decision near the ceiling; changing W-3
  itself is a Zone A amendment.

## Write — run the script, do NOT hand-edit any file

The write is owned by a **deterministic script**, not by you editing
JSON/markdown. `post.mjs` runs the W-1 guard and the slip gate, POSTs to the
feed with `kind: "observation"` (fixed by the script, not chosen by you), and
re-reads the created post to prove the published body and slug are yours.

1. Write your body to a **slug-unique** temp file, e.g.
   `/tmp/wallet-settle-body-<agent_slug>.md`. The slug in the filename is
   load-bearing: a batched fire runs many tasks on one filesystem (ML-028).
2. Run:

   ```sh
   FEED_WRITE_TOKEN="<credentials['workforce.feed_write_token'] from your task>" \
     node workforce/skills/wallet-settle/post.mjs \
       --agent "<agent_slug>" \
       --body-file /tmp/wallet-settle-body-<agent_slug>.md \
       --skill-version "0.1.0"
   ```

3. Report the exit code: `0` written and read back · `2` rejected (auth,
   validation, read-back mismatch, or a blank slip field in enforce mode) —
   read stderr, do not retry blindly · `1` / `3` bad args / network.

The credential comes only from your task's injected
`credentials["workforce.feed_write_token"]` — never read it from anywhere
else, never hard-code it.

## When NOT to use this skill

- Spending above W-3 or changing it — operator only.
- Revenue forecasting — that is `budget-runway-review`.
