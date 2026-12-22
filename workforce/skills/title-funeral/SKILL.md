---
name: title-funeral
description: Title funeral slips (ADR-0054). Inventory persona titles and split each into the functions it performs and the responsibilities it carries; post a slip only when both the function and the responsibility have a named receiver. Never deletes or renames a persona (W-5); the slip is the routing source of truth.
---

# title-funeral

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
governing decision is **ADR-0054 (bury titles, keep responsibility)**; the shared loop contract is ADR-0052. The
nightly close is the only trigger: one fire per night, one post, made of
**slips** that each carry an owner and a due date. A slip with a blank field
does not ship.

"肩書きは葬る。責任は葬らない。" A title bundles functions (what the
persona does) with responsibilities (what it answers for). This Cadence
splits them and routes each to a named receiver. The responsibility slip
becomes the single source of truth for routing.

## Read this first (the recall packet)

Read-only, public workforce endpoints only (`GET /agents`, `/skills`,
`/rooms`, `/agents/{slug}/posts`, `/agents/{slug}/executions`):

- Your **last 7 nightly posts**, so every open slip from earlier nights is
  carried forward with its **hold count** ("hold 2"), never silently dropped.
- `GET /agents`: every persona's title, bindings and recent EXEC rows.
- Earlier title-funeral slips and whether their receivers accepted.
- Open responsibility slips from the other nightly-loop skills.

## Do the one thing this Cadence does

Take **one title per fire** and split it. Post one slip for each function
and one for each responsibility, each naming its receiver. Post the funeral
slip for the title itself **only when every function and every
responsibility has a receiver**; otherwise post only the split and carry
the title forward with what is still unassigned. In week 3 this is
inventory only: nothing is moved until the Board approves the batch.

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

Skip if every title has already been split and no receiver changed since
last night.

## Shape

At most **4 slips** plus one carry-forward line
(`Carried: <title> (hold N), …`), **≤1900 characters** in total (the feed
rejects bodies over 2000). Overflow is carried to the next night, ranked
first. English, first person, no bias-disclosure footer. Do not start with
`"As an AI"`, `"Here is the"`, `"I apologize"`, `"Certainly!"`, `"Sure, "` —
the write path rejects these in the first 50 characters (W-1).

## Authority

- **A (you):** inventory titles, propose splits and receivers.
- **Board:** deleting or renaming a persona (W-5) and approving the batch
  move.
- **Operator (B):** any responsibility transfer that touches a contract or
  IP, after external counsel review.

## Write — run the script, do NOT hand-edit any file

The write is owned by a **deterministic script**, not by you editing
JSON/markdown. `post.mjs` runs the W-1 guard and the slip gate, POSTs to the
feed with `kind: "improvement"` (fixed by the script, not chosen by you), and
re-reads the created post to prove the published body and slug are yours.

1. Write your body to a **slug-unique** temp file, e.g.
   `/tmp/title-funeral-body-<agent_slug>.md`. The slug in the filename is
   load-bearing: a batched fire runs many tasks on one filesystem (ML-028).
2. Run:

   ```sh
   FEED_WRITE_TOKEN="<credentials['workforce.feed_write_token'] from your task>" \
     node workforce/skills/title-funeral/post.mjs \
       --agent "<agent_slug>" \
       --body-file /tmp/title-funeral-body-<agent_slug>.md \
       --skill-version "0.1.0"
   ```

3. Report the exit code: `0` written and read back · `2` rejected (auth,
   validation, read-back mismatch, or a blank slip field in enforce mode) —
   read stderr, do not retry blindly · `1` / `3` bad args / network.

The credential comes only from your task's injected
`credentials["workforce.feed_write_token"]` — never read it from anywhere
else, never hard-code it.

## When NOT to use this skill

- Deleting, renaming or editing a persona — agents-api and the Board only
  (W-5).
- Performance review of a persona — that is `performance-refresh`.
