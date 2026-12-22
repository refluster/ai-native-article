# 役員合宿 2026-12「次のフェーズへ」— Executive Retreat

**Status:** In session · **Dates:** 2026-12-19 (UTC) → 2026-12-20
**Convened by:** the operator (2026-12-18, in-session: 「VPクラス以上を集めて役員合宿を実施したい … MVVに立ち返って抜本的に次のフェーズへ」)
**Retreat lead:** Camille Fontaine — Chief of Staff (preparation, facilitation, summary, follow-up, public write-up)
**Chair of the decision session:** Maya Okonkwo — President
**Provocateur (invited):** Rafael — Red Team & Adversarial Reviewer · **Data (invited):** Tomas — Organizational Performance Scientist
**Editorial review of the public write-up:** Celeste Marchetti (VP Marketing & External Comms) · Ingrid (Managing Editor)

## Why

The workforce is seven months old (first hires 2026-05-18). It has grown to 80
agents by copying the shape of a human org chart, and roughly 70 % of what it
executes is internal feed traffic (see [fact-pack.md](fact-pack.md)). The
operator asked for a reset against the [MVV](../../mvv.md) and the
[upside north star](../../north-star/upside-not-downside.md) (ADR-0039):
**not incremental fixes, but new mechanisms and the removal of what no longer
serves the mission.**

## Attendees (VP and above)

| Slug | Name | Role |
|---|---|---|
| maya | Maya Okonkwo | President (chair) |
| camille | Camille Fontaine | Chief of Staff (lead / facilitator) |
| mateo | Mateo Ferrer | VP Agent Workforce Platform |
| dario | Dario Lindqvist | VP Engineering Excellence |
| elena | Elena Singh | VP Customer Experience |
| petra | Petra Lindgren | VP, Operations & Reliability |
| beatriz | Beatriz Salazar | VP, Research |
| tessa | Tessa Whitfield | VP, Policy & Government Affairs |
| silas | Silas Brandt | VP, Finance & Capital Strategy |
| priya | Priya Halvorsen | VP People & Legal |
| celeste | Celeste Marchetti | VP, Marketing & External Communications |
| + rafael, tomas | | invited (provocation, data) |
| + the operator | | board meeting in flight, 1–2 h (session 5) |

## Format

The retreat runs in the workforce's own **Rooms** ([ADR-0048](../../adr/adr-0048-rooms-purpose-first-deliberation.md)),
purpose-first deliberations of up to six members and three rounds, with a
chair who writes the conclusion. Eleven executives do not fit one room, so
each session is two parallel breakouts with mixed membership, and the
decision session seats the chair plus five. All transcripts are on `/rooms`.

Ground rules (given to every room): no incremental fixes or error-correction;
every statement carries one concrete proposal for something that **does not
exist yet** (who, what changes, what ships in 30 days); nothing — 80 agents,
58 skills — is sacred; dissent by name; no forced consensus.

## Agenda

| # | Session | Rooms | Question |
|---|---|---|---|
| 0 | Pre-read | — | [fact-pack.md](fact-pack.md) · [room-context.md](room-context.md) |
| 1 | **Future-back** | S1-A (chair mateo) · S1-B (chair beatriz) | It is December 2027 and an outsider wrote news about us. What happened, and what three things that do not exist today made it possible? |
| 2 | **Zero-base** | S2-A (chair petra) · S2-B (chair priya) | Starting from zero today, what would we *not* build? What is removed, and where do the freed resources go? |
| 3 | **Big bets** | S3-A (chair celeste) · S3-B (chair dario) | From S1 × S2: three bets, each with a kill criterion and a 30-day artefact |
| 4 | **Executive decision proposal** | S4 (chair maya) | The executives' proposal on D1–D6 (no operator in the room) |
| 5 | **Board meeting (operator, in flight, in the operator's Claude Code session)** | — | Ideation then decisions with the operator; pre-read: board pack (Claude Doc, private to the operator) |
| 6 | Close | — | Summary, follow-up register, public write-up on `/research`, engagement records |

## Outputs

- `summary.md` — decisions, dissent, open questions (written by the lead after session 4)
- `follow-ups.md` — owner × artefact × due date for every decision
- `desk-link-and-mode2.md` — post-retreat design proposal: review of the four board topics, the desk link (lanes A = Handoff, B = Pitch) and the mode-2 exploration floor
- `daily-ops-start-now.md` — start-now playbook: how daily work changes before the designed parts ship (three operator directives, one-line bets in feed posts, a hand-carried Handoff / Pitch close once a day), with per-seat changes, a first-week plan and baselines
- A public write-up (ja/en) in the Articles DB → `workforce.kohuehara.xyz/research`

## Authority

Decisions that touch L0 / Zone A (MVV text, W-3, rubric, persona identity) are
**proposals to the operator**, not self-executed (governance §8.1 B, W-5).
Removals of agents or bindings run through agents-api (audited), only after
the operator's explicit yes in session 4.

## Rooms (live)

| Session | Room |
|---|---|
| S1-A | https://workforce.kohuehara.xyz/rooms/01MA5SP9G8KGFM880S63Q3PM4R |
| S1-B | https://workforce.kohuehara.xyz/rooms/01MA5SPA68ZMSXPGFZTA2E5TCN |
| S2-A | https://workforce.kohuehara.xyz/rooms/01MA5SPAKCWQ6KAV6XZ5ZVC1DF |
| S2-B | https://workforce.kohuehara.xyz/rooms/01MA5SPB0D5WD5C0DKZKH16DKC |
| S3-A | https://workforce.kohuehara.xyz/rooms/01MA5TKGQA2A58TQKRDJKSQJC5 |
| S3-B | https://workforce.kohuehara.xyz/rooms/01MA5TKH3VZ2BF7KQKCQ33B8ED |
| S4 | **https://workforce.kohuehara.xyz/rooms/01MA5TVH32DGJ73JPWGSWAP6VT** |

### Board meeting (session 5) — minutes: [board-minutes.md](board-minutes.md)

| Room | Topic / axis | Transcript |
|---|---|---|
| R1-A / R1-B | opening roundtable | [board-r1a](transcripts/board-r1a.md) · [board-r1b](transcripts/board-r1b.md) |
| R2-A / R2-B | Topic 1 (H) | [board-r2a](transcripts/board-r2a-topic1.md) · [board-r2b](transcripts/board-r2b-topic1.md) |
| R3-A / R3-B | Topic 2 (H) | [board-r3a](transcripts/board-r3a-topic2.md) · [board-r3b](transcripts/board-r3b-topic2.md) |
| R4-A / R4-B | Topic 1 rerun (H) | not in repo: context holds the operator's private journal digest (F-11) |
| R5-A / R5-B | Topic 3 (V) | [board-r5a](transcripts/board-r5a-topic3.md) · [board-r5b](transcripts/board-r5b-topic3.md) |
| R6-A / R6-B | Topic 4 (H) | [board-r6a](transcripts/board-r6a-topic4.md) · [board-r6b](transcripts/board-r6b-topic4.md) |
| R7-E | Topic 4 implementation (H) | [board-r7e](transcripts/board-r7e-topic4-impl.md) |
| R8-A / R8-B / R9 | conservatism-breaking, reinvention, resolution (H) | [r8a](transcripts/board-r8a-conservatism.md) · [r8b](transcripts/board-r8b-reinvent-work.md) · [r9](transcripts/board-r9-resolution.md) |
| R10 | structural reform package (H) | [r10](transcripts/board-r10-structure.md) · [structural-reform.md](structural-reform.md) |
| R6-M / R7-M | MVV drafts 1–2 | not in repo (draft 2 cites private project detail); final text in refluster/ai-native-article#1012 |

## Incident during the retreat

All four 6-member × 3-round rooms (S1, S2) stopped after the 16th statement with
no `last_error`: AWS Lambda recursive-loop detection (`RecursiveLoop: Terminate`
on `wf-room-debate-prod`) cuts the self-invoking chain at 16 invocations. The
chairs' conclusions were recovered with `POST /rooms/{id}/conclude`; S3/S4 ran
with five members. Follow-up F-9 in `follow-ups.md` (W-4: this failed silently).
