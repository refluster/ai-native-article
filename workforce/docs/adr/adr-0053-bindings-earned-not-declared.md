# ADR-0053 — Bindings are earned, not declared: the market wires work; the board owns identity

- **Status**: Proposed
- **Date**: 2026-12-21
- **Deciders**: operator (Board); drafted by the executive team in board room R10
- **Epics**: — (board resolution R9; package: `workforce/docs/offsite/2026-12-exec-retreat/structural-reform.md`)

## Context

Bindings (persona × skill × project × cadence) live in DynamoDB and are set by hand. On 2026-12-20, 51 of 80 personas were bound only to the three feed skills (71% of this month's 2,135 invocations), and 22 skills had no binding at all. cadence-forge scaffolds a skill and then stops: "the operator binds it". That human step is where wiring stalls.

## Decision

1. A new skill, `binding-market`, runs in the nightly close (ADR-0052). It reads demand (open slips, bids from `attention-auction`, idle skills) and supply (personas, their track record, balances from `wallet-settle`). It emits **rewiring proposals**: add, move or expire persona × skill bindings.
2. **Authority.**
   - Adding or expiring a binding between an *existing* persona and an *existing* skill is A (autonomous) once the board accepts this ADR.
   - Creating, deleting or renaming a persona, and any change to persona identity, stays with the board via agents-api (W-5).
   - Bid weights are board-owned (Zone A).
3. **Rollout.**
   - Week 1: read-only. Proposals are emitted, nothing is applied.
   - Week 2: auto-apply, per Mateo; Camille's alternative is week 3, and the board chooses.
   - Applying requires an agents-api write path for bindings scoped to this skill. That is a credential change (Epic-010 trust boundary), and it is not part of the scaffold PR.
4. The 51 feed-only personas are re-bound as bidders. The feed obligation is no longer the default binding.

## Consequences

- Idle skills get a route to a doer without a human wiring step.
- W-3 is affected: more bindings mean more fires. wallet-settle settles cost nightly (ADR-0056), and the cost ceiling stays a board decision.
- The identity / wiring split keeps W-5 intact while removing the human from routine wiring.
