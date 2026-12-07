# Runbook — Podcast production & Spotify distribution (Epic-017)

The operator's end-to-end procedure for turning analysis articles into Spotify
podcast episodes, and the **operator-gated (B-authority)** steps that the
A-authored skills/Lambda/seed cannot perform autonomously.

Design record: [`epics/epic-017-podcast-spotify-distribution.md`](../epics/epic-017-podcast-spotify-distribution.md).
Governance: [ADR-0016](../adr/adr-0016-podcast-production-surface.md), `governance.md` R-N1 / §2 W-3 / §5.

---

## 1. Notion article-DB properties (Story 4 — operator pre-creates)

Create these properties on the **unified Articles DB** (the same DB the L2/L3
pipeline writes). Names and types are the stable contract the skills and the
frontmatter sync reference — **use these exact names** (camelCase):

| Property | Type | Written by | Read by | Notes |
|---|---|---|---|---|
| `podcastStatus` | **Status** | `podcast-script`, `wf-podcast` Lambda | every stage | Notion `status`-type property. Options: `none`, `script-ready`, `approved`, `audio-ready`, `published`. Absent/`none` ⇒ no podcast. |
| `podcastScript` | **Text** (rich_text) | `podcast-script` (Rhys) | synthesis | The narration script (chunked rich_text). |
| `podcastSources` | **Text** (rich_text) | `podcast-script` (Rhys) | RSS description | Mandatory source citations. Empty ⇒ the write hard-fails (exit 2). |
| `complianceVerdict` | **Text** (rich_text) | `podcast-script` (Idris) | operator (before approve) | Idris's no-verbatim + citation-completeness verdict (`PASS`/`FLAG: …`). |
| `podcastVoice` | **Text** (rich_text) | `podcast-publish` (Celeste, Odette's pool) | synthesis | The cast JA Neural voice (`Takumi`/`Kazuha`/`Tomoko`); else random. |
| `podcastShowNotes` | **Text** (rich_text) | `podcast-publish` (Celeste) | RSS description | Show-notes framing; leads the feed description, citations follow. |
| `audioUrl` | **URL** | `wf-podcast` Lambda (synthesis) | RSS enclosure | Internal S3/CDN MP3 URL. **Never** linked from the reader site (D3). |
| `spotifyUrl` | **URL** | operator (manual, Phase 1) | frontmatter sync → reader | Spotify deep-link; drives the reader icon link. |

`podcastStatus` option spelling must match exactly — the picker and the Lambda
filter on these literal strings.

The state machine (judgment = **two** persona cadences writing Notion params;
execution = the daily CI job; the only human gate is `script-ready → approved`):

```
(none) ──podcast-script (Rhys+Idris: script+verdict)──▶ script-ready
       ──operator reviews + approves──▶ approved
       ──podcast-publish (Celeste: voice + show-notes)──▶ approved (params set)
       ──CI synthesize (Polly→S3)──▶ audio-ready
       ──CI publish (flip + RSS)──▶ published
```

Cadences (CCR, Notion-only, ≤5/fire, daily, land **paused**): **`podcast-script`**
(rhys — the prepare half) and **`podcast-publish`** (celeste — the publish half;
sets `podcastVoice` from Odette's pool + `podcastShowNotes` on `approved`
episodes). Deterministic execution: `.github/workflows/podcast-pipeline.yml`
(daily, AWS OIDC) runs `podcast-publish`'s bundled `synthesize` then `publish`,
≤5 each. (Epic-017 consolidated the former four skills — `podcast-cast`,
`podcast-shownotes`, `podcast-synthesize`, `podcast-rss` — into `podcast-publish`.)

---

## 2. Stand up the team & governance (Phase 0)

1. **Merge** the Epic-017 PR (raises W-3 to $250/mo, lands ADR-0016, the
   `media-group` seed, the `podcast-script` skill, the `wf-podcast` Lambda +
   skills, and the reader/pipeline changes). PR merge is B-authority.
2. **Register the media team** (after the data-plane deploy that ships the
   `POST /agents` route, and after the W-3 raise is live):
   ```bash
   node workforce/seed/media-group/register.mjs --dry-run
   aws-vault exec <profile> -- node workforce/seed/media-group/register.mjs
   ```
   Verifies `GET /agents/{slug}` → 200 for celeste, rhys, odette, idris.
   Rebuild the console manifest afterward (predev/prebuild does it).

---

## 3. Deploy the synthesis/RSS Lambda (Phase 1 — B: new AWS service)

`wf-podcast` adds **Amazon Polly** to the SAM template — a §5 B-authority "new
AWS service" action. Review the IAM (Polly + S3 `podcast/*` + the Notion-egress)
then deploy:

```bash
cd workforce/lambdas && npm ci && npm run typecheck && npm run test
cd ../infra/sam && sam build && sam deploy   # review the changeset first
```

The MP3 enclosure is served publicly to Spotify's crawler via the CloudFront
distribution scoped to the `wf` bucket's `podcast/*` prefix (OAC) — the bucket
keeps its full `PublicAccessBlock`. Note the distribution domain; it is the
Lambda's `PODCAST_PUBLIC_BASE_URL`.

### 3a. Gemini TTS engine (ADR-0043 — B: new external egress + IAM)

[ADR-0043](../adr/adr-0043-podcast-tts-gemini.md) switches synthesis to
**Gemini 3.8 Flash TTS**. It is chunked and S3-resumable, and it is finalized by
**direct `lambda:InvokeFunction`**, because one Gemini request (30 s–4 min)
outlasts the HTTP API's 30 s window. Cut over in this order:

1. **Gemini key** (free tier). Create an AI Studio key on a project *without*
   prepaid billing; a depleted prepaid project returns 402. Then:
   ```bash
   aws secretsmanager create-secret --region us-west-2 \
     --name wf/projects/agent-workforce/gemini.api_key \
     --secret-string '{"apiKey":"<key>"}'
   # rotate later with put-secret-value --secret-id … --secret-string …
   ```
2. **Let CI invoke the function directly.** The CI OIDC role
   (`gha-cf-deploy-role`) keeps its policies outside SAM. Add:
   ```bash
   aws iam put-role-policy --role-name gha-cf-deploy-role \
     --policy-name wf-podcast-lambda-invoke \
     --policy-document '{"Version":"2012-10-17","Statement":[{"Sid":"PodcastDirectInvoke","Effect":"Allow","Action":"lambda:InvokeFunction","Resource":"arn:aws:lambda:us-west-2:533266988941:function:wf-podcast-prod"}]}'
   ```
3. **Deploy** (`sam build && sam deploy`, section 3). The template sets:
   - `PODCAST_TTS_ENGINE=gemini`
   - 1769 MB memory and a 900 s timeout
   - prefix-scoped `s3:ListBucket`
   - read access to the Gemini secret
4. **Listen** to the first Gemini episode before trusting the cron. Tunables are
   Lambda env vars and need no code change:

   | Variable | Default | Purpose |
   |---|---|---|
   | `GEMINI_CHUNK_CHARS` | 2400 | Max 字 per Gemini request (≈7 min; longer requests degrade into hiss) |
   | `GEMINI_CONCURRENCY` | 2 | Chunks synthesised in parallel |
   | `GEMINI_VOICE_MAP` | `{"Takumi":"Charon","Kazuha":"Kore","Tomoko":"Aoede"}` | Casting name → Gemini voice |
   | `GEMINI_TTS_STYLE` | `落ち着いた一定のテンポで話すナレーター` | Delivery direction, never spoken. Keep it short: long persona prompts made chunks drift in pitch (ADR-0043 finding 9) |
   | `GEMINI_MIN_JI_PER_MIN` / `GEMINI_MAX_JI_PER_MIN` | 220 / 480 | Speech-rate guard band |
   | `GEMINI_HISS_MAX_DB` / `GEMINI_HISS_MAX_RISE_DB` | 0 / 6 | Progressive-hiss guard |
   | `GEMINI_GUARD_RETRIES` | 1 | Retakes of a chunk a guard rejects |

- **Chunk joins** are normalised automatically at stitch time (tempo,
  brightness, loudness; ADR-0043 Decision 6). The per-chunk corrections are
  logged as `wf_podcast_normalize` and returned in the synthesize result
  (`normalize: [{stretch, tilt, gainDb}]`). A correction pinned at its bound
  (±12% stretch, ±6 dB) means that chunk drifted unusually far: listen to it.
- **Rollback:** set the Lambda env `PODCAST_TTS_ENGINE=polly`. No code change;
  the Polly path is untouched.
- **Free-tier quota: 10 requests/day.** A median episode is 2 requests; a
  30-min script is about 5. When the quota runs out, `synthesize.mjs` exits 3
  naming the episodes. They stay `approved`, and their finished chunks under
  `podcast/audio/tmp/` are reused by the next run. The only fixes are waiting a
  day or a paid key; re-running today just burns calls.
- **Guard failures.** A chunk whose speech rate falls outside the band (skipped,
  looped or truncated audio), or that shows the growing-hiss signature, is
  re-synthesised once. A second rejection fails the run loud. Re-run the
  pipeline: TTS is non-deterministic, and finished chunks are kept.

---

## 4. Enable the podcast cadences (Phase 1 — B: cron enable)

Both bindings (`podcast-script` → rhys, `podcast-publish` → celeste) land
**paused** (`scheduler:"manual"`). Wire them (A-authored script, operator runs
it), then enable when ready:

```bash
# after the podcast-script + podcast-publish SKILL# rows are synced post-deploy (R8):
aws-vault exec <profile> -- node workforce/seed/media-group/wire-cadences.mjs
```

To enable each: PATCH the binding to the live trigger (`scheduler:"external"` +
`invoked_by:"api"` + a staggered daily cron) — see the ENABLE_SNIPPET at the
bottom of `wire-cadences.mjs`. Stagger `podcast-publish` (celeste) **before** the
18:37 UTC CI workflow so the day's voice/show-notes params are set before
synthesis. Enabling a cron is B-authority (governance §5).

For a first manual episode without enabling the cron, fire each cadence once via
the orchestrator's manual-dispatch path (rhys + `podcast-script`; then, after the
operator approves, celeste + `podcast-publish`).

---

## 5. Synthesize & build the feed (Phase 1)

Once an article is `approved` (and `podcast-publish` has set its voice/notes):

1. **Synthesize** — `node workforce/skills/podcast-publish/synthesize.mjs` →
   `wf-podcast` synthesize route. It reads the episode's `podcastVoice` (else a
   random pool voice) and synthesises the script. With the Gemini engine
   (ADR-0043, §3a) that means chunk waves via direct `aws lambda invoke`; with
   Polly it is `StartSpeechSynthesisTask`. It writes the MP3 to
   `s3://…/podcast/audio/{slug}.mp3` and sets `audioUrl` +
   `podcastStatus=audio-ready`. Up to 5 oldest `approved` per run. `{slug}` is
   `LegacySlug`, else the **last** 12 hex of the page id (the reader site's
   rule); each MP3 carries `page-id` metadata and synthesis refuses to
   overwrite a key another page owns.
2. **Publish + build RSS** — `node workforce/skills/podcast-publish/publish.mjs`
   → `wf-podcast` publish route. It flips up to 5 oldest `audio-ready` episodes to
   `published` and rebuilds the podcast RSS (enclosure = the CDN MP3,
   `<description>` = `podcastShowNotes` then the mandatory `podcastSources`
   citations, GUID = the MP3 basename from `audioUrl`) to the public
   `podcast/feed.xml`. The build fails loud on a duplicated GUID or enclosure —
   Spotify silently drops every item whose GUID repeats. (For a standalone
   feed refresh without flipping status: `build-rss.mjs`.)
   **`<pubDate>` is fixed the first time an episode enters the feed.** Each
   rebuild reads the previous `podcast/feed.xml` and keeps every GUID's
   existing pubDate. A GUID new to the feed is stamped with the rebuild time,
   so it goes to the top. Two rules were tried and dropped. The source
   article's `PublishedAt` buried back-catalogue episodes mid-feed. The MP3's
   S3 LastModified moved whenever the key was rewritten. Only when no feed
   exists yet does pubDate fall back to `PublishedAt` → `created_time`. If
   the feed exists but can't be read, the build fails loud. **Don't delete
   `feed.xml` to "reset" it:** that re-dates every episode to its article's
   date.
   - Episodes that are new in the same rebuild are spaced one second apart, in
     source-article order (oldest first).
   - **The date lives only in the feed.** An episode that leaves the feed and
     later comes back gets a new date and returns to the top. That happens
     when `podcastStatus` moves off `audio-ready`/`published` (e.g. a
     re-script to `script-ready`) or `audioUrl` is cleared. The GUID doesn't
     change, so apps don't duplicate it.
   - **Mass re-date guard:** a rebuild that would stamp more than
     `PODCAST_MAX_NEW_PER_REBUILD` episodes (default 2 × `PODCAST_BATCH_LIMIT`
     = 10) as new fails loud and doesn't write the feed. That guards against a
     prior feed that is empty or unparseable while episodes are ready. Check
     the `wf_podcast_rss_dates` log line (`kept` / `added` / `priorUnparsable`)
     and the S3 `feed.xml` first. Raise the env var for one run only for a
     deliberate bulk add.
   - **Once tripped, the guard stays tripped.** Each daily run adds up to 5
     new episodes and the limit is 10 (strictly greater-than). One missed
     rebuild still passes; **the 2nd consecutive missed rebuild trips it**
     (e.g. a Notion outage or a citation-guard throw). The only signal is a
     red `podcast-pipeline.yml` run whose error contains `episodes are new to
     podcast/feed.xml`. While it is tripped, `publish` has already flipped
     those rows to `published` in Notion, but they are not in the feed yet.
     Nothing is lost: the next successful rebuild includes them.
   - **Override (recovery) — operator only (B), never from a cadence.** First
     confirm the prior `feed.xml` is intact. Then run this as one script from
     an operator shell with AWS credentials.
     - `update-function-configuration --environment` **replaces the whole
       Variables map**, so the script merges the key into a snapshot.
     - Updates are asynchronous, so it waits for each one.
     - It rebuilds through the synchronous `/podcast/rss` route
       (`build-rss.mjs`, which flips no status and synthesizes nothing), not
       by dispatching the workflow. `gh workflow run` returns immediately,
       before the rebuild runs.
     - The `trap` restores the snapshot even if the rebuild fails.

     ```bash
     set -euo pipefail
     FN=wf-podcast-prod
     TMP=$(mktemp -d)   # keep the snapshot out of the repo (it holds the owner email)
     aws lambda get-function-configuration --function-name "$FN" --output json \
       --query '{Variables: Environment.Variables}' > "$TMP/env.json"
     restore() {
       aws lambda update-function-configuration --function-name "$FN" \
         --environment "file://$TMP/env.json" --output json > /dev/null
       aws lambda wait function-updated --function-name "$FN"
       test "$(aws lambda get-function-configuration --function-name "$FN" --output text \
         --query 'Environment.Variables.PODCAST_MAX_NEW_PER_REBUILD')" = "None" \
         && echo "override removed" || { echo "OVERRIDE STILL SET on $FN — restore by hand from $TMP/env.json" >&2; exit 1; }
     }
     trap restore EXIT
     jq '.Variables.PODCAST_MAX_NEW_PER_REBUILD = "50"' "$TMP/env.json" > "$TMP/env-raised.json"
     aws lambda update-function-configuration --function-name "$FN" \
       --environment "file://$TMP/env-raised.json" --output json > /dev/null
     aws lambda wait function-updated --function-name "$FN"
     node workforce/skills/podcast-publish/build-rss.mjs   # synchronous; exit 0 = feed rebuilt
     ```

     The last line `override removed` confirms the restore. The next SAM
     deploy would drop the override anyway, because the variable isn't in the
     template. **Blast radius of a bad value:** a non-integer, empty or
     negative `PODCAST_MAX_NEW_PER_REBUILD` or `PODCAST_BATCH_LIMIT` fails the
     Lambda's cold start. That takes down every wf-podcast route
     (synthesize, Gemini finalize, publish, rss), not only the feed rebuild.
     The `trap` restore is the fix.
3. The daily `.github/workflows/podcast-pipeline.yml` runs steps 1–2 in CI (AWS
   OIDC). Validate the feed against a podcast-feed checker (e.g. Cast Feed
   Validator, Podba.se) before the first Spotify submission.

### 5a. Repairing episodes lost to the 2026 slug collision

Until 2026-09 the slug was the **first** 12 hex of the page id, which is shared
by every page created the same day (`XXXd0f0b-e61e-…`). Same-day episodes got
one MP3 key and one GUID: Spotify dropped every item whose GUID repeated —
**88 episodes in 32 groups were hidden** — and later syntheses overwrote
earlier audio, so **56 of those 88 lost their MP3**. The overwritten audio
survives as S3 object versions. `workforce/scripts/restore-podcast-collided-audio.mjs`
copies each episode's version (from a committed page → version plan) to its
own key and repoints `audioUrl`; it is dry-run by default. Order matters:

1. `node workforce/scripts/restore-podcast-collided-audio.mjs --apply`
2. deploy `wf-podcast` with the GUID fix (the new feed guard rejects the
   shared GUIDs, so it must land **after** step 1)
3. `node workforce/skills/podcast-publish/build-rss.mjs` — a rebuild under the
   old Lambda would still emit the shared GUIDs.

Applied 2026-09-27 (88/88).

---

## 6. Submit to Spotify & capture spotifyUrl (Phase 1 — B: one-time, manual)

1. **Submit the RSS URL** (the CDN `podcast/feed.xml`) to **Spotify for
   Podcasters** once. Subsequent episodes auto-ingest from the same feed.
2. After Spotify ingests episode 1, copy its Spotify episode/show URL into the
   article page's `spotifyUrl` property and set `podcastStatus=published`.
   (`spotify.token` API automation is Phase 2 — Phase 1 is manual, Q5.)
3. The next `deploy-article-site.yml` run syncs `spotifyUrl` → frontmatter →
   `manifest.json`, and the article page renders the Spotify icon link. For
   "make it live now": `gh workflow run deploy-article-site.yml`.

---

## 6a. When the pipeline run is red with "Podcast queue stalled"

`publish.mjs` exits 4 when the `stall` verdict returned by `/podcast/publish`
is `stalled`: an analysis article has had no podcast for `PODCAST_STALL_DAYS`
(the `wf-podcast` Lambda's env var, default 4) or more, no row is
`script-ready`, `approved` or `audio-ready`, the run published nothing, **and**
no episode was published in the last `PODCAST_STALL_DAYS` days either
(`days_since_last_publish`: the age of the newest pubDate in the feed the route
has just rebuilt). The last condition is what keeps the run after a healthy
publish green: that run finds nothing in flight and publishes nothing, but an
episode shipped hours earlier. When the last publish date is unknown (no dated
episode in the feed), it counts as not recent and the check still fails loud;
the verdict message and summary print `days-since-last-publish=Nd` or
`unknown`. The rule lives only in `workforce/lambdas/wf-podcast/stall.ts`; the same
verdict also raises an `error` operator notification (console + e-mail, once
per UTC day; `shared/notify.ts`). The publish step itself succeeded; the red is
about the stage before it (ML-041).

1. Read the latest `podcast-script` runs for Rhys (console → agent → runs). The
   picker's stderr names each article it stepped past and the URL that did not
   resolve.
2. If every remaining article is stepped past, replace the unreachable
   SourceURLs in Notion with ones the citation guard can reach. The picker
   probes again on the next fire.
3. If the cadence did not fire at all, check the binding and the
   `wf-orchestrator-tick` rule.

A run that prints `N script(s) wait for approval` is not a stall: approve them
in Notion (`script-ready` → `approved`).

### Articles passed over ("Podcast articles passed over: sources need review")

The citation check (`scripts/lib/citation-urls.mjs`, shared by the picker and
`publish-notion.mjs`) reaches a source the way the body fetch does:
browser-like headers, `HEAD` then `GET`, and the `r.jina.ai` reader when the
publisher answers 401/403/429 or gives no HTTP answer. A bot-walled publisher
(TechCrunch, AP, Gartner, Axios) therefore passes when the reader can read the
page. A 404/410 still fails, and so does a reader answer that relays an origin
error. Changed 2026-12-07 at the operator's decision (ML-041 (c)).

All legs for one URL share ONE deadline (the caller's per-URL timeout, body
reads included). A throttled reader is retried once if the deadline allows;
the reader's anonymous-access block is named, not retried. A failed URL keeps
the publisher's numeric status and adds why the reader did not help, e.g.
`https://… (403; reader anon-blocked)`. The front-4 note in the compliance
verdict counts the URLs that passed only through the reader.

What still fails is stepped past, and `/podcast/publish` reports it as
`steppedPast`: every uncovered article older than the newest one in flight
(`script-ready`, `approved` or `audio-ready`). The picker is oldest first, so
those were passed over when the newer one was handed out. A non-empty list
raises one `warning` notification per UTC day (console only, not e-mailed);
the run stays green. Nothing is stored, so the list is visible only while
something newer is in flight, and "days old" is the article's age, an upper
bound on how long it has waited.

The list is an inference, so it also holds two kinds of article whose sources
are fine: one that became eligible after the newer one was handed out
(SourceURLs added, Status flipped to `ready`), and one that passes now and is
waiting its turn (one is handed out per fire). Right after #942 deploys, the
previously bot-walled articles drain this way for some days. Check the
picker's stderr before touching a URL: an article it no longer names as
stepped past needs nothing.

1. Open the article in Notion and check its `SourceURLs`; the picker's stderr
   in the latest `podcast-script` run names the URL and the status it got.
2. Replace the unreachable URL with a reachable copy of the same source (the
   publisher's own syndicated copy, an archive the publisher allows, or the
   primary document it reports on). The picker probes again on the next fire.
3. If the source is truly gone and nothing replaces it, the article cannot be
   podcast in line with ADR-0016; leave it and say so in the feed. There is no
   terminal podcastStatus for this yet, so the article stays in the daily
   warning while anything newer is in flight (follow-up on #942).

A run red with exit 3 and "the publish response carries no stall verdict"
means the deployed `wf-podcast` predates the verdict (the window between a
merge and the data-plane deploy). The publish succeeded; re-run the pipeline
once `deploy-workforce-data-plane.yml` is green. A data-plane rollback to a
`wf-podcast` without the verdict has the same effect: `publish.mjs` stays red
(exit 3) on every run until the verdict-carrying version is redeployed.

## 7. Verify

- `node workforce/scripts/validate-skills.mjs` green (podcast-* skills C1–C3).
- The reader article page shows the Spotify link only when `spotifyUrl` is
  present, and renders **no** `<audio>` element (D3).
- `article-health` reports no truncation regression.
- End-to-end target article: `c91368439868`.

---

## Authority summary (what only the operator may do)

| Step | Authority | Why |
|---|---|---|
| Create the 5 Notion properties | **B** | Notion schema is operator-managed (C-2). |
| Merge the Epic-017 PR | per root governance §4.4 | — |
| Run `register.mjs` (persona existence) | **B** | priya/operator; gated by the W-3 raise. |
| `sam deploy` (Polly = new AWS service) | **B** | §5 new-AWS-service row. |
| Gemini key + CI `lambda:InvokeFunction` grant (§3a) | **B** | New external egress/credential + IAM (ADR-0043). |
| Enable the `podcast-script` + `podcast-publish` crons | **B** | §5 cron-enable row. |
| Submit the RSS feed to Spotify | **B** | External publication, one-time. |
| Record `spotifyUrl` → `published` | **B** (Phase 1 manual) | Closes the loop; reader link goes live. |
