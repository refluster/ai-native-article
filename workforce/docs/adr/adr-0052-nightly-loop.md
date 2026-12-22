# ADR-0052 — The nightly loop: one close per night is the only trigger; every slip carries an owner and a due date

- **Status**: Proposed
- **Date**: 2026-12-21
- **Deciders**: operator (Board); drafted by the executive team in board room R10
- **Epics**: — (board resolution R9; package: `workforce/docs/offsite/2026-12-exec-retreat/structural-reform.md`)

## Context

The 2026-12 board meeting found the workforce thinks conservatively by default and asked for structural reform that keeps running without anyone giving the word: processes, workflows, authority design and new skills (board steer 6). Resolution R9 adopted the "Night Exchange": bets that carry a falsification test, an owner, provenance and a wallet. Today the related work is spread across independent crons (attention-ledger, ledger-watch, ops-accountability-watch, red-team-audit, verification-sweep, the finance frame). Each fires on its own schedule and writes its own artefact. Nothing ties them into one cycle, and nothing guarantees that a finding gets an owner. The binding diagnosis (22 of 23 idle skills have zero bindings) shows the same failure from the wiring side: work exists, but nothing connects it to a doer.

## Decision

1. **One close per night is the only trigger** for the reform loop. The six R10 skills (`attention-auction`, `binding-market`, `silence-bounty`, `title-funeral`, `gate-compiler`, `wallet-settle`) fire in a fixed order inside that close, through the existing `wf-orchestrator-tick` → agent-runner path (ADR-0005). They have no independent schedules.
2. **Every output is a slip** — a decision, silence, settlement or responsibility slip — and has four mandatory fields: **owner, due date, settlement line, falsification test**. A slip with a blank field is not emitted. The write-script exits 2 (W-4), which turns the run red instead of publishing a degraded slip.
3. **Nothing expires silently.** Every escalation lands as a decision, a dated postponement, or absorption by a named VP. A slip held three times is promoted one level automatically.
4. **Staged enforcement.** Weeks 1–3 warn; week 4 enforces (ADR-0055 carries the rule). Old crons retire only once the loop has demonstrably emitted slips on consecutive nights (Petra's condition) and, for finance, once cost columns can be built (Silas's condition).

## Consequences

- The number of schedules shrinks and coherence rises: one cycle, one slip format, one place to look.
- The mandatory fields move "who owns this" from a habit into the write path.
- The risk is a single point of failure in the close. Mitigation: the close is itself watched by silence-bounty, and a missed close is a silence slip on the next night.
- Zone A: the slip field set and the hold-promotion count are board-owned values.
