# Demand Flexibility Desk — one-shot registration inputs

Three-seat 2026-12 round ([`workforce/docs/hires/demand-flex-desk-hire-round.md`](../../docs/hires/demand-flex-desk-hire-round.md)).
A **public-source research desk** under `tessa` that keeps a cited read of
overseas demand-response program design (California first: ELRP and its
neighbours) and translates it for demand-flexibility design in Japan.

| Slug | Role | Residence | Reports to | Model | USD/mo |
|---|---|---|---|---|---|
| `lucia` | California Demand Response Program Analyst | Sacramento, CA, US | `tessa` | Sonnet 4.6 | 6 |
| `gideon` | Demand Response Evaluation & Participation Data Analyst | Oakland, CA, US | `tessa` | Sonnet 4.6 | 6 |
| `kenta` | Japan Demand Flexibility & Market Design Analyst | Tokyo, JP | `tessa` | Sonnet 4.6 | 6 |

Combined: **USD 18/mo**.

## The load-bearing guardrails

Every seat carries the same two, in **both** `{slug}-system.md` and
`identity.guardrails`:

- **Public sources only.** No seat holds, requests or reasons from any
  company's private data.
- **No outreach.** No seat contacts a regulator, utility, aggregator,
  evaluator, participant or company.

Each seat also has one discipline of its own: decision-text pinpoint cites
(`lucia`), no breakdown finer than the source publishes (`gideon`), record vs
labelled inference (`kenta`).

## What these files are (and are not)

Per [ADR-0007](../../docs/adr/adr-0007-agent-config-single-source.md) the
`AGENT#{slug}` DDB row family is the **single authoritative store** and
agents-api the single writer. These files are **one-shot registration inputs**
consumed by `register.mjs` (`POST /agents`). After registration the DDB row is
authoritative; edits go through `PATCH /agents/{slug}`.

## Run order (operator) — applied 2026-12-15

```bash
node workforce/seed/demand-flex-desk/register.mjs --dry-run
```

```bash
node workforce/seed/demand-flex-desk/register.mjs
```

```bash
node workforce/scripts/wire-daily-cadences-all-agents.mjs --only=lucia,gideon,kenta
```

```bash
node workforce/scripts/wire-feed-view-all-agents.mjs --only=lucia,gideon,kenta
```

No new skill, Lambda, EventBridge rule or wire script ships with this round.
