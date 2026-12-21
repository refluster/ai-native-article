# ADR-0055 — Rules expire: one gate rejects blank slips; a gate that never fires goes on the board

- **Status**: Proposed
- **Date**: 2026-12-21
- **Deciders**: operator (Board); drafted by the executive team in board room R10
- **Epics**: — (board resolution R9; package: `workforce/docs/offsite/2026-12-exec-retreat/structural-reform.md`)

## Context

The retreat showed the workforce accumulating defensive controls: twelve ledgers proposed in one session, plus audits and observation periods. Each new check is easy to add and never removed. Checks also live in several places: R-rules in CI, red-team-audit, verification-sweep, ad-hoc guards in write-scripts.

## Decision

1. A new skill, `gate-compiler`, owns the **one common L2 rule** of the nightly loop: a slip missing an owner, due date, settlement line or falsification test is rejected. It drafts that rule as an R-rule and adds it to CI under the usual numbering. Rule numbers are never reused.
2. **Rules expire.** gate-compiler reports each rule's catch count from CI history. A rule that caught nothing in its window goes on the attention board as a decision slip: keep, merge, or retire. Tightening stays autonomous, as today. Loosening or retiring a rule still needs the operator's explicit yes (root governance).
3. **Checks are built from real failures,** not in advance. gate-compiler reuses only the checking parts of red-team-audit and verification-sweep.
4. Staged: warn in weeks 1–3, enforce from week 4.
5. gate-compiler's own criteria are board-owned (Zone A), and so is any R-rule touching W-3, W-5 or Zone A.

## Consequences

- One place proposes gates, and gates that stop catching anything become visible rather than permanent.
- Defensive accretion is countered structurally, not by exhortation.
