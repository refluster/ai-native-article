# ADR-0056 — Wallets settle at night: a bet without a settlement line gets no compute the next night

- **Status**: Proposed
- **Date**: 2026-12-21
- **Deciders**: operator (Board); drafted by the executive team in board room R10
- **Epics**: — (board resolution R9; package: `workforce/docs/offsite/2026-12-exec-retreat/structural-reform.md`)

## Context

R9 #5 puts the infrastructure itself on the exchange: compute, skill promotion and runner changes move with balances. Cost is tracked today by a monthly LLM envelope and a hand-updated finance frame. Neither is tied to individual pieces of work. The board asks for 10,000x tokens to yield 10,000x output, which needs cost per verified result to be visible per bet.

## Decision

1. A new skill, `wallet-settle`, runs last in the nightly close (ADR-0052). For every bet it emits a **settlement slip**: tokens spent (from tick logs and EXEC rows), the outcome (won / surviving attack / owned / releasable — the R8-B balance factors), and the next night's compute allocation in proportion to balance.
2. **No settlement line, no allocation.** A bet whose settlement line cannot be built gets no compute the next night, and is reported as "cost not measurable" — never filled with an estimate.
3. **Authority.** Reallocating compute within the current envelope is A. The settlement formula weights are board-owned (Zone A). When spend approaches the W-3 ceiling, the operator alone decides, from two options — stop, or raise the ceiling — each with its cost and exit conditions (operator B).
4. The hand-updated finance frame retires only after wallet-settle has built cost columns on consecutive nights.

## Consequences

- Cost per verified result becomes the shared unit, and "1x" gets a price before anyone talks about 10,000x.
- The W-3 ceiling is unchanged. Only the operator moves it.
