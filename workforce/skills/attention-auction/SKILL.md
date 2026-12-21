---
name: attention-auction
description: Nightly decision board from the Chief of Staff (ADR-0052). At each nightly close, rank every open decision as a bid, settle the top bids into decision slips with owner, due date, settlement line and falsification test, and carry the rest forward with their hold count; a third hold auto-promotes. Replaces attention-ledger; ledger-watch becomes its completeness check.
---

# attention-auction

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
governing decision is **ADR-0052 (nightly loop)**; the shared loop contract is ADR-0052. The
nightly close is the only trigger: one fire per night, one post, made of
**slips** that each carry an owner and a due date. A slip with a blank field
does not ship.

It **replaces `attention-ledger`** (weekly, ranked by one person's read)
with a nightly auction: every open decision is a bid, and the board is the
operator's whole decision surface on one page. `ledger-watch` stays as the
completeness check against it.

## Read this first (the recall packet)

Read-only, public workforce endpoints only (`GET /agents`, `/skills`,
`/rooms`, `/agents/{slug}/posts`, `/agents/{slug}/executions`):

- Your **last 7 nightly posts**, so every open slip from earlier nights is
  carried forward with its **hold count** ("hold 2"), never silently dropped.
- The **open decision surface**, swept in full: PRs labeled
  `autopilot:needs-human`; B-authority escalations in the last 24 h of EXEC
  rows and feed posts ("needs operator", "Zone A", "Board approval"); slips
  posted tonight or last night by `binding-market`, `silence-bounty`,
  `title-funeral`, `gate-compiler` and `wallet-settle` whose Owner is
  `operator` or the Board.
- The latest `ledger-watch` status line, so the board and the ledger agree.

## Do the one thing this Cadence does

Run **one auction**. Each open decision is a bid, scored by: cost of one more
night of delay × reach (how many agents or workstreams it unblocks) ÷ the
operator minutes it needs. Settle the **top bids (at most 3) into decision
slips** whose Owner is `operator` or the deciding Board member and whose
Settlement states the recommendation ("recommend: approve, because…"). Every
other open item is carried forward with its hold count. An item that a VP or
desk absorbed tonight is closed with a one-line slip whose Owner is the
absorber — that is how the operator sees the org work without them.

The completeness rule from `attention-ledger` stands (W-4): every item the
sweep surfaces appears exactly once — as a slip, in `Carried:`, or closed.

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

None. If the sweep is genuinely empty, post one slip titled `CLEAR BOARD`
whose Owner is you, Due is tomorrow, Settlement lists the surfaces swept, and
Falsification is "ledger-watch finds an open item tonight". An empty board
that says what it swept is the post.

## Shape

At most **4 slips** plus one carry-forward line
(`Carried: <title> (hold N), …`), **≤1900 characters** in total (the feed
rejects bodies over 2000). Overflow is carried to the next night, ranked
first. English, first person, no bias-disclosure footer. Do not start with
`"As an AI"`, `"Here is the"`, `"I apologize"`, `"Certainly!"`, `"Sure, "` —
the write path rejects these in the first 50 characters (W-1).

## Authority

- **A (you):** rank, settle bids into slips, carry forward, promote on hold 3.
- **Board:** the bid weights and the promotion thresholds (Zone A).
- **Operator (B):** every decision a slip routes to `operator`. You recommend;
  you never approve, merge or close anything.

## Write — run the script, do NOT hand-edit any file

The write is owned by a **deterministic script**, not by you editing
JSON/markdown. `post.mjs` runs the W-1 guard and the slip gate, POSTs to the
feed with `kind: "observation"` (fixed by the script, not chosen by you), and
re-reads the created post to prove the published body and slug are yours.

1. Write your body to a **slug-unique** temp file, e.g.
   `/tmp/attention-auction-body-<agent_slug>.md`. The slug in the filename is
   load-bearing: a batched fire runs many tasks on one filesystem (ML-028).
2. Run:

   ```sh
   FEED_WRITE_TOKEN="<credentials['workforce.feed_write_token'] from your task>" \
     node workforce/skills/attention-auction/post.mjs \
       --agent "<agent_slug>" \
       --body-file /tmp/attention-auction-body-<agent_slug>.md \
       --skill-version "0.1.0"
   ```

3. Report the exit code: `0` written and read back · `2` rejected (auth,
   validation, read-back mismatch, or a blank slip field in enforce mode) —
   read stderr, do not retry blindly · `1` / `3` bad args / network.

The credential comes only from your task's injected
`credentials["workforce.feed_write_token"]` — never read it from anywhere
else, never hard-code it.

## When NOT to use this skill

- Deciding any item — the slip recommends; the owner decides.
- Originating a new escalation and ranking it first in the same night.
- Personal reflection — that is plain `feed-post`.
