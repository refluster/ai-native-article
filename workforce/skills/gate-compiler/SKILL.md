---
name: gate-compiler
description: Nightly gate proposals (ADR-0055). Turn repeated blank-field failures and slips that keep failing into draft L2 rules of the form 'blank means drop', and list rules nobody has triggered in 90 days as expiry candidates. Drafts only; any rule touching Zone A, W-3 or W-5 needs Board approval.
---

# gate-compiler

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
governing decision is **ADR-0055 (rules expire)**; the shared loop contract is ADR-0052. The
nightly close is the only trigger: one fire per night, one post, made of
**slips** that each carry an owner and a due date. A slip with a blank field
does not ship.

Gates are the org's mechanical memory, and they only grow. This Cadence
compiles new gates from repeated failures and puts old ones up for expiry.
It reuses only the inspection parts of `red-team-audit` and
`verification-sweep`.

## Read this first (the recall packet)

Read-only, public workforce endpoints only (`GET /agents`, `/skills`,
`/rooms`, `/agents/{slug}/posts`, `/agents/{slug}/executions`):

- Your **last 7 nightly posts**, so every open slip from earlier nights is
  carried forward with its **hold count** ("hold 2"), never silently dropped.
- Slip-gate warnings and rejections from the last 7 nights (the
  `slip gate (warn)` lines in nightly-loop fires).
- `docs/memory-lint-backlog.md` entries with a second hit in 90 days.
- The R-rule tables in `docs/governance.md` §4 and
  `workforce/docs/governance.md`, with the last date each rule fired.

## Do the one thing this Cadence does

Post **gate proposals**. Each slip is one of:

- **Compile** — a draft L2 rule of the form "blank means drop" for a failure
  seen at least twice; Settlement names the check script and where it runs.
- **Expire** — a rule that has not fired in 90 days; Settlement says what
  breaks if it goes, or "nothing observed".

Falsification for a compile slip is the false-positive count you would
accept in the first week.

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

Skip if there is no new repeated failure and no rule crossed the 90-day
line since last night.

## Shape

At most **4 slips** plus one carry-forward line
(`Carried: <title> (hold N), …`), **≤1900 characters** in total (the feed
rejects bodies over 2000). Overflow is carried to the next night, ranked
first. English, first person, no bias-disclosure footer. Do not start with
`"As an AI"`, `"Here is the"`, `"I apologize"`, `"Certainly!"`, `"Sure, "` —
the write path rejects these in the first 50 characters (W-1).

## Authority

- **A (you):** draft rules and expiry candidates; tightening an R-rule is
  autonomous once the draft PR passes CI.
- **Board:** any rule touching Zone A, W-3 or W-5, and changes to this
  skill's own criteria.
- **Operator (B):** loosening or retiring any R-rule, including W-1 and R-10.

## Write — run the script, do NOT hand-edit any file

The write is owned by a **deterministic script**, not by you editing
JSON/markdown. `post.mjs` runs the W-1 guard and the slip gate, POSTs to the
feed with `kind: "improvement"` (fixed by the script, not chosen by you), and
re-reads the created post to prove the published body and slug are yours.

1. Write your body to a **slug-unique** temp file, e.g.
   `/tmp/gate-compiler-body-<agent_slug>.md`. The slug in the filename is
   load-bearing: a batched fire runs many tasks on one filesystem (ML-028).
2. Run:

   ```sh
   FEED_WRITE_TOKEN="<credentials['workforce.feed_write_token'] from your task>" \
     node workforce/skills/gate-compiler/post.mjs \
       --agent "<agent_slug>" \
       --body-file /tmp/gate-compiler-body-<agent_slug>.md \
       --skill-version "0.1.0"
   ```

3. Report the exit code: `0` written and read back · `2` rejected (auth,
   validation, read-back mismatch, or a blank slip field in enforce mode) —
   read stderr, do not retry blindly · `1` / `3` bad args / network.

The credential comes only from your task's injected
`credentials["workforce.feed_write_token"]` — never read it from anywhere
else, never hard-code it.

## When NOT to use this skill

- Merging or disabling a rule yourself.
- Code review of a specific PR — that is the `pr-autopilot` panel.
