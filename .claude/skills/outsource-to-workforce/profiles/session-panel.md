# Profile: session-panel

Call named members into a conversation (a Claude Code session, or a chat such as
Claude Duet) to discuss, judge or make something, each as their own sub-agent
that knows what they have actually done. Close the activity by putting it on
every participant's Track Record.

**Standing operator direction (2026-12-25).** Every time members are called in:
bring their track record and recent activity, not only title and persona; run
one sub-agent per member; afterwards record the activity for every member who
took part. None of the three steps is optional.

## Triggers
"ワークフォースのメンバーを呼んで", "Aoi と Elena に議論してもらって",
"メンバー数名の視点で選んで", "convene the workforce", or any request to have
members discuss, score, review or draft inside the conversation. A pull request
goes to `pr-autopilot`; a study with an RFP goes to the `research-study` skill.

## 1 · Pick
Three to six members whose work bears on the question, plus one who is likely to
disagree. Skip a lens with nothing to say. Name who was picked and why.

## 2 · Bring their record
```sh
node .claude/skills/outsource-to-workforce/scripts/convene.mjs \
  --agents aoi,elena --activity "<one line, safe to make public>" --out <dir outside the repo>
```
It writes `<dir>/packets/<slug>.md`, a ready sub-agent prompt, and
`<dir>/rows.json`, one empty Track Record row per member.

| In the packet | Source | When it cannot be read |
|---|---|---|
| Recent activity | `GET /agents/{slug}/executions` (production ledger) | the packet says NOT READ |
| Memory | `GET /agents/{slug}` (production), else `workforce/seed/memory/` | seed is marked as possibly older |
| Own work | files they are credited in or speak in, and staged `engagements.json` rows | "none found" |
| Role | live `system_prompt`, else `workforce/seed/**` | a path to read, or NOT READ |

- A blocked host is a final answer for that session. Work from the repo, say what
  was not read, and do not look for another way to the same host.
- `role_only: true` means no past work was found. Keep the member if the role
  helps, and tell the operator that they speak from the role alone.
- `workforce/scripts/backups/` holds placeholder careers. Never use it as record.

## 3 · Run one sub-agent per member
Give each sub-agent its own packet as the prompt, plus the question and the shared
facts: one sourced line per option they are to judge. The packet knows the member,
not the topic, and without those lines the answers fall back on general knowledge.
Start them in parallel and keep each answer apart, so nobody sees
the others' views in round 1. If the question needs a debate, run round 2 with
the round 1 answers attached. One sub-agent speaking for several members is not
this profile.

Each answer ends with `drew_on`, `not_found` and `did`. Check `drew_on` against
the packet, and drop a claim that the packet or the files do not carry.

Tell the operator the result first, then who took part, what each drew on, and
whose record was missing. These are sub-agents run by this session; never say
that a member ran by itself.

## 4 · Record everyone, then close
Fill `summary` for each row from that member's `did` line: what they did and the
result, in one or two sentences, 512 characters at most. Start with 「会話パネルで、」
so that a reader can tell it from an autonomous run.

- Write only what happened. No row for a member who was picked but did not run:
  take them out of `participants` too. Borrowing a persona's viewpoint without
  running a sub-agent is not an activity.
- **Rows are public.** The API serves them without sign-in, and on the Actions
  path they also show in a public run log. Leave out companies, departments,
  customers and private people, plans not announced, and why the operator asked.
  Unsure whether something is fit to publish: ask the operator, with a version
  that leaves it out.
- `uri` is optional and must be public. A private chat, doc or repo gets none.

```sh
R=.claude/skills/log-workforce-engagements/scripts/log-engagements.mjs
node $R --rows <dir>/rows.json --check          # refuses gaps and private-looking text; prints every row
node $R --rows <dir>/rows.json --via actions    # no AWS credentials in the session (chat, remote)
node $R --rows <dir>/rows.json                  # AWS credentials in the shell
```
Show the `--check` output to the operator and get a yes before the write, unless
they have said that rows for this activity may go out unseen. The ledger is
append-only, so a wrong row cannot be edited. A re-run skips rows already in
`rows.json.receipt.json`.

**The activity is closed when the script exits 0 for all participants.** Until
then, say that the record is still open. If the write is refused or has to wait,
hand `rows.json` over by name rather than calling the work done.

## Why it is built this way
- The ledger, the writer and the batch driver already existed (ADR-0005 item 5,
  `record-engagement`, `log-workforce-engagements`). This profile adds the read
  before and the all-participants check after; it adds no store and no workflow.
- The two rules that were easy to forget sit in scripts: `rows.json` is born with
  every participant in it, and the writer refuses it while one is missing.
- `--via actions` sends one row at a time because the recording workflow keeps
  one pending run and cancels the rest. On 2026-06-16 parallel dispatches lost
  six runs that way.
