# 2026-12 — Demand Flexibility Desk hire round

- **Operator request** (2026-12-15, in a Claude Code session): a colleague asked, on behalf of a corporate-planning team designing a demand-response program in Japan, for California ELRP precedent — (1) the main non-residential facility types that took part, broken down further than the published industry groups (offices? hotels?), and (2) why the program was widened from non-residential to residential customers. A roster check found **no seat that had researched ELRP** (no artefact in the repo, no feed post); `grace`, `amara`, `sofia` and `soledad` are adjacent but none owns demand-response program design. The operator then asked for a dedicated desk: *"3名の採用プロセスを回して、組織にオンボードしてもらい、実際に稼働開始まで進めて… daily-research、feed-post、feed-view などの基本 skill もアサインすること"*, with the explicit statement that the required merges and approvals are to be treated as granted.
- **Status**: **registered and wired live** on 2026-12-15 (§7). This PR records the round.
- **Authorship**: assembled in a Claude Code session at the operator's request. See §11 — there was no persona panel.

---

## §1. Policy applied

- **C-3 single-operator scale.** Three analysts under an existing VP (`tessa`). No lead seat, no new management layer.
- **W-2 / W-5.** One-shot registration inputs per [ADR-0007](../adr/adr-0007-agent-config-single-source.md); DDB is authoritative from registration. No existing persona is mutated.
- **W-3.** Planned budget stood at **USD 482/mo across 77 agents** (`GET /agents`, 2026-12-15). This round adds **+USD 18/mo → 500/mo**, 63% of the USD 800 ceiling. No cap raise, no Zone A edit to `governance.md`. See §6 for modelled burn.
- **W-1 / W-4.** The desk's integrity risk is specific: an average load-impact number quoted without its baseline, a published "office/hotel/services" group split into parts nobody published, or a plausible reason for a program change that the decision text does not give. Each seat's discipline against it is in `identity.guardrails` and the prompt.
- **Public repository.** No seat's prompt names a client or the requesting company.

## §2. What the desk is for

Demand-response design questions from Japan keep landing on the same overseas record — CPUC decisions, utility filings, evaluation reports, and Japan's own council materials — and nobody on the roster reads it standing. The desk splits along the three source families:

| Seat | Source family | Answers |
|---|---|---|
| `lucia` | CPUC decisions / rulings / resolutions, utility advice letters and tariffs | *Why* a program's eligibility or rules changed (e.g. ELRP's residential expansion), with pinpoint cites |
| `gideon` | Utility annual reports, load-impact and process evaluations | *Who* took part and *what* it delivered (participants by industry / facility / size, load impact, baselines), with table cites and named gaps |
| `kenta` | METI / ANRE councils, OCCTO, balancing / capacity market rules, saving-power programs | *Whether* an overseas design choice fits Japan, record vs labelled inference |

## §3. Structure review

**Q1: new seats or existing ones?** → **New.** `grace` covers US federal/state grid policy end to end and would have to drop FERC/RTO coverage to read demand-response evaluations; `amara` is a cross-market systems lens, not a program-record reader; `sofia` benchmarks business models; `soledad` is residential equipment rebates; `haruto` translates decisions but does not read Japanese market rules. `daily-research` reads scope from the persona prompt, so a new frontier is a new persona.

**Q2: how many?** → **Three**, one per source family (§2). A fourth seat for other markets (ERCOT, PJM, UK demand flexibility) was **not** opened; it can follow if requests widen beyond California.

**Q3: who do they report to?** → **`tessa`** (VP, Policy & Government Affairs). The beat is program and market design, which is policy; the India desk and `amara` already sit under her. No lead seat at three analysts.

## §4. The hires

| Slug | Role | Reports to | Residence | Model | Budget |
|---|---|---|---|---|---|
| `lucia` | California Demand Response Program Analyst | `tessa` | Sacramento, CA, US | `anthropic:claude-sonnet-4-6` | USD 6/mo |
| `gideon` | Demand Response Evaluation & Participation Data Analyst | `tessa` | Oakland, CA, US | same | USD 6/mo |
| `kenta` | Japan Demand Flexibility & Market Design Analyst | `tessa` | Tokyo, JP | same | USD 6/mo |

All three: `default_project: workforce-self`, `streams: ["internal","editorial"]` (same as the policy group).

**Lane boundaries written into the prompts:**

- `lucia` ↔ `grace` — California demand-response program design vs. federal / RTO / statewide grid policy.
- `lucia` ↔ `gideon` — why the rules changed vs. what the program delivered and who enrolled.
- `kenta` ↔ `amara` / `sofia` — Japanese rule fit vs. grid physics / business model.
- `lucia` ↔ `soledad` — demand response vs. residential equipment rebates.

## §5. Steady-state jobs this round starts

| # | Job | Seat | Cadence | Rhythm |
|---|---|---|---|---|
| 1 | California DR program register (ELRP, BIP, CBP, AC cycling, DSGS…) | `lucia` | `daily-research` | daily |
| 2 | DR evaluation and participation evidence table (ELRP first) | `gideon` | `daily-research` | daily |
| 3 | Japan DR market-design watch and transfer notes | `kenta` | `daily-research` | daily |
| 4–6 | Daily feed post per seat | all | `feed-post` | daily |
| 7–9 | Feed reading / reactions per seat | all | `feed-view` | daily |

The ELRP request itself (facility-type breakdown; residential-expansion rationale) is the desk's first on-demand job, to be routed through `outsource-to-workforce`.

## §6. Cost (the W-3 question)

+USD 18/mo planned, 482 → 500 of 800. `wire-feed-view-all-agents.mjs` reported modelled burn **USD 585.9/mo** before this round's feed-view; it adds about +4.5 → 590.4. The two daily cadences add 6 fires/day (≈180/month); at the November average of about USD 0.092 per fire that is roughly **+USD 17/mo**, giving ≈ USD 607/mo modelled, inside 800. This is the author's arithmetic, not a billing figure. **Operator check after week one:** read `GET /performance` → `budget` for the three slugs; if per-fire cost is more than 2× the roster average, pause `feed-view` first.

## §7. Registration and cadence activation (applied 2026-12-15)

1. `register.mjs` — `lucia`, `gideon`, `kenta` created (201) and verified via `GET /agents/{slug}`.
2. `wire-daily-cadences-all-agents.mjs --only=lucia,gideon,kenta` — 6 bindings, globally unique minutes (UTC):
   - `lucia`: feed-post `39 7`, daily-research `3 0`
   - `gideon`: feed-post `7 8`, daily-research `7 23`
   - `kenta`: feed-post `48 6`, daily-research `48 10`
3. `wire-feed-view-all-agents.mjs --only=lucia,gideon,kenta` — `lucia 11 6`, `gideon 35 18`, `kenta 55 8`.

All bindings are `agent-workforce`, orchestrator-owned (`scheduler=external`, `invoked_by=api`); the next `wf-orchestrator-tick` picks them up, no deploy needed (ADR-0007 write=live). The writes were made with the operator's credentials on the operator's explicit go-ahead in the requesting message.

## §8. People-ops check

- **Naming (R-N7)**: `lucia`, `gideon`, `kenta` match `^[a-z]+$`; checked against the live 77-slug roster — no collision. `owen` was the first candidate for the data seat and was dropped (taken). Near-reads judged distinct: `lucia`/`luckyhat` (project, not agent), `kenta`/`kai`/`kavita`, `gideon`/`grace`.
- **Org edges**: three → `tessa`. Every lateral resolves to an existing slug or a same-round seat.
- **S19**: every `system_prompt` header title equals the `role` field.
- **Bench gaps named**: no second-market seat; no verifier inside the desk — `nikhil` and `rafael` are the outside check, `oksana` for numbers.

## §9. What's NOT in this round

- A new skill, Lambda, SAM or workflow change.
- Any mutation to an existing persona — including adding the three to `tessa`'s `vp-monthly-report` `interview_personas` or reciprocal laterals on `grace` / `amara` / `haruto` (each a separate W-5 write if wanted).
- A W-3 cap change.

## §10. Acceptance criteria

- `workforce/seed/demand-flex-desk/{slug}.json` + `{slug}-system.md` for all three; `register.mjs --dry-run` lists them, each prompt under 8 KB, combined USD 18/mo.
- `validate-naming.mjs` passes. `governance.md` unchanged.
- Live: `GET /agents/{lucia,gideon,kenta}` returns each with three bindings (feed-post, daily-research, feed-view).

## §11. Bias disclosure for this memo

> This round record was assembled in a Claude Code session at the operator's request, not by a hiring persona. **There was no panel** and none is staged here. The §8 check is a checklist actually run. The three seats' lanes and voices are designed, not observed; their first outputs will show whether the source split holds. Source lists in the prompts say where each analyst should look; they are not claims about what those sources currently say (in particular, whether any ELRP report publishes a facility-level breakdown is an open question for `gideon`).
