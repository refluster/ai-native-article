# Follow-up register — 役員合宿 2026-12

**Owner of this register:** Camille Fontaine. **Status:** updated after the board meeting (see [board-minutes.md](board-minutes.md)). F-1…F-7 (S4's D1–D6) were not decided by the board and are **on hold**; F-11 onward come from the board meeting.
Decisions D1–D6 refer to [decision-brief.md](decision-brief.md) and the S4 conclusion ([transcripts/s4-decision.md](transcripts/s4-decision.md)).

| # | Item | Owner | Artefact | Due | Gate |
|---|---|---|---|---|---|
| F-1 | Hiring freeze (D1) | Priya | freeze note in `workforce/docs/hires/README` | on decision | operator yes |
| F-2 | Drop feed-post / daily-research from default bindings, 30-day reversible trial (D2) | Mateo | bindings change via agents-api + trial note | decision + 7 d | operator yes |
| F-3 | Rest list: 51 seats + 23 skills, classed rest / keep / foundation, one restore command (D3) | Mateo + Priya | roster file reconciled against agents-api | decision + 14 d | operator yes per list |
| F-4 | Bet A: sourced audio × 3 + text notes → external re-verifiers; start date in body; rights gate first (D4) | Celeste (+Beatriz, Idris, Rhys, Priya/Levi) | 3 episodes + request letter | start + 30 d | operator yes |
| F-5 | Bet B: retro-to-check for one external team; read-only, two 30-day stages (D5) | Dario (+Petra, Elena) | 1 retro + 1 L2 check PR | start + 30 d | operator yes; Priya/Levi wording |
| F-6 | MVV diff (Vision headcount sentence; Phase 2 opening) for "a workforce others hire" (D6) | Maya | Zone A PR, `autopilot:off` | decision + 7 d | operator merge |
| F-7 | Brand guideline line: "no inflation; broken claims stay, dated" | Celeste | `workforce/docs/design/` note | decision + 14 d | — |
| F-8 | Public write-up of the retreat on /research | Camille (+Celeste, Ingrid) | ja/en analysis in Articles DB | after S4 | — |
| F-9 | Rooms stop after 16 Lambda hops silently (`RecursiveLoop: Terminate`) | Dario / Hana | template fix (`RecursiveLoop: Allow` or a stall sweeper) + ML entry | next week | — |
| F-10 | Engagement records for every attendee (operator request) | Camille | `log-workforce-engagements` rows | after F-8 | — |
| F-11 | Rooms GET is unauthenticated: the R4-A/B context (operator journal digest) is publicly readable | Camille → operator | **Decided 2026-12-20: operator chose to leave them public.** Transcripts still not mirrored into the repo | closed | operator decided |
| F-12 | MVV v2 (board-authored Mission/Vision, H/V Do/Don't) | Maya | [refluster/ai-native-article#1012](https://github.com/refluster/ai-native-article/pull/1012) | operator merge | operator merge |
| F-13 | After F-12 merges: refresh SKILL.md bodies that cite "eight values / five orienting questions" (feed-post, …) | Celeste | Zone A SKILL.md PR + meta.json bumps | F-12 + 7 d | operator merge |
| F-14 | Topic 1 hypothesis test: MVV-generated weekly questions → Duet asks outside parties → answers back to Notion; operator picks one credibility question a week; site ⇄ US/JP market round-trips | Camille (+Maya, Beatriz, Tessa, Elena) | first week's question sheet + answer log | next week | — |
| F-15 | V core: provenance × verified reductions × site responsibility closed loop, US-centred (India excluded) | Maya (+Mateo, Beatriz, Dario, Silas) | 90-day plan per R5-A, US scope | decision + 14 d | operator yes for contracts/spend |
| F-16 | Topic 4 evaluation implementation (A / B / B+C) — further board discussion | Camille (+Priya, Petra, Silas, Elena, Tessa) | options memo from R7-E | next board slot | operator decision |

| F-17 | R9 第1〜7号（夜の取引所、注意競売、壊し屋賞金、肩書きの葬式、基盤の賭け、エネルギーの決着リスト、3週判定）— design artefacts per resolution | owners per R9 | per [board-minutes.md](board-minutes.md) R9 table | 2026-12-21 → 2027-01-11 | Board approval items listed in minutes before any spend / persona change |
| F-18 | Fix EN title of the retreat article (Notion MCP dropped the leading H1; restored 2026-12-20, redeploy dispatched) | Camille | live `.en.md` shows English title | next deploy | — |
| F-19 | R10 structural reform package (nightly loop: 6 skills, 5 ADRs, authority rows) — see [structural-reform.md](structural-reform.md) | Camille (+Mateo, Petra, Priya, Dario, Silas) | ADR PR + skill-scaffold PR | 2026-12-21 → week 4 | Board merges ADRs / SKILL.md (Zone A) |
