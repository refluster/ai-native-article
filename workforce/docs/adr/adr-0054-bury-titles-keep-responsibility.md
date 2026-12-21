# ADR-0054 — Bury the job titles, keep the responsibility: the responsibility slip is the single source of routing

- **Status**: Proposed
- **Date**: 2026-12-21
- **Deciders**: operator (Board); drafted by the executive team in board room R10
- **Epics**: — (board resolution R9; package: `workforce/docs/offsite/2026-12-exec-retreat/structural-reform.md`)

## Context

The persona roster copies human job titles (VP, PM, legal, audit), and with them human-organisation conservatism. Board resolution R9 #4 ("title funeral") and the MVV v2 value 「肩書きは葬る。責任は葬らない。」 call for working by function. Routing who receives a finding is currently split: owner-routing tables in ops-accountability-watch, ad-hoc mentions, persona roles.

## Decision

1. A new skill, `title-funeral`, takes inventory each night (ADR-0052). For every title it emits a **responsibility slip** that separates *function* (what work it does) from *responsibility* (who answers for an irreversible decision).
2. **The responsibility slip is the only source for routing.** owner-routing reads it, and no second table is maintained. A slip with no owner falls to a visible catch-all whose count is shown on the board.
3. **Funerals only when complete.** A title is retired only when both its functions and its responsibilities have a named destination. The actual persona change goes through agents-api with board approval (W-5). Week 3 is inventory only.
4. Responsibility for irreversible decisions — money, publication, contracts, external commitments — always ends at a named human. Transfers that touch contracts or IP are reviewed by outside counsel (operator B).

## Consequences

- Persona definitions shrink toward functions, and responsibility stays explicit.
- Routing has one source, so a dangling owner becomes visible instead of silent.
- Zone A: destination rules and the slip field definitions are board-owned.
