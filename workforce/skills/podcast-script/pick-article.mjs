#!/usr/bin/env node
// podcast-script picker — choose ONE analysis (L3/L4) article that has no
// podcast yet, oldest first, so the Cadence turns the back-catalogue into
// episodes deterministically. Mirror of article-level2/pick-l1-source.mjs in
// shape (query the unified Articles DB, apply the coverage filter, oldest-first,
// emit JSON or a skip), but the "coverage" key here is the article's own
// `podcastStatus` property rather than a separate covered-URL set.
//
// Eligibility (all must hold):
//   - Type == "analysis"                          (the L3/L4 synthesis articles)
//   - Status ∈ {ready, published}                  ("live" = what the site serves.
//                                                   fetch-notion.mjs exports every
//                                                   row with NO Status filter, and
//                                                   the post-GAS cadences write
//                                                   Status=ready with nothing left
//                                                   to flip it to published — that
//                                                   value survives only on legacy
//                                                   migrated rows. Requiring
//                                                   "published" alone starved this
//                                                   picker of every cadence-authored
//                                                   article. draft/archived stay out.)
//   - podcastStatus is empty or "none"             (no podcast exists yet)
//   - SourceURLs is non-empty                      (citable — an article with no
//                                                   sources can't produce a
//                                                   compliant episode and would
//                                                   block the oldest-first queue)
//   - every SourceURL resolves right now           (the same check publish-notion.mjs
//                                                   runs on the citations at write
//                                                   time. An article that cannot
//                                                   pass it is stepped past, not
//                                                   handed out: it would fail the
//                                                   write on every fire and hold
//                                                   the head of the queue — ML-041.
//                                                   Nothing is stored, so it is
//                                                   probed again next fire and
//                                                   handed out once it resolves.)
//
// Output (stdout, single JSON line):
//   { pageId, slug, title, sourceUrls, date, blocked }  — the chosen article, or
//   { skip: true, reason, blocked }                      — nothing to hand out this fire
// `blocked` lists the older articles stepped past: [{ slug, title, unreachable:
// [{ url, status }] }]. Each is also named on stderr. Replacing an unreachable
// SourceURL with a reachable copy is the operator's call, not the cadence's.
//
// The walk is bounded by PODCAST_PICK_MAX_CANDIDATES (default 40) and by
// PODCAST_PICK_BUDGET_MS (default 90000); each URL gets PODCAST_PICK_URL_TIMEOUT_MS
// (default 8000) as ONE deadline across every leg of the check (HEAD, GET and
// the r.jina.ai reader, body reads included; citation-urls.mjs). When a bound stops the walk with nothing picked, the answer
// is incomplete and the script exits 3 rather than reporting a skip.
//
// The chosen article's BODY is not returned here (it can be large); the SKILL
// instructs the agent to ground the script in the published article markdown
// (kohuehara.xyz) and the cited sources. `sourceUrls` is the citation seed.
//
// NOTION_API_KEY comes from the task's injected
// credentials["notion.integration_token"].apiKey. The unified DB id is a
// non-secret constant (already committed in article-level2 + the pipeline),
// overridable by NOTION_DB_ID for tests.
//
// Exit codes:
//   0  — printed a pick OR a skip (both are success; read the JSON)
//   1  — bad env (no API key, malformed bound)
//   3  — Notion API / network error, or the walk could not give a complete
//        answer: nothing picked and either no source got an HTTP response at
//        all (the runner's egress, not the publishers) or a bound cut the walk
//        short. The JSON is still printed, with `incomplete: true`.

import { ensureProxyAwareEntry } from "../../../scripts/lib/proxy-bootstrap.mjs"
ensureProxyAwareEntry(import.meta.url)

import { UNIFIED_DB_ID, propText, queryAll, slugFromId } from "../../scripts/lib/notion.mjs";
import { extractCitationUrls, verifyCitationsResolve } from "../../../scripts/lib/citation-urls.mjs";
import { createSourceProbe, looksLikeEgressFailure, pickFirstReachable } from "../../../scripts/lib/podcast-queue.mjs";

const apiKey = process.env.NOTION_API_KEY;
if (!apiKey) {
  console.error("pick-article.mjs: NOTION_API_KEY is required (credentials['notion.integration_token'].apiKey)");
  process.exit(1);
}
const posInt = (name, def) => {
  const n = Number(process.env[name] ?? def);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`pick-article.mjs: ${name} must be a positive integer (got "${process.env[name]}")`);
    process.exit(1);
  }
  return n;
};
const maxCandidates = posInt("PODCAST_PICK_MAX_CANDIDATES", 40);
const budgetMs = posInt("PODCAST_PICK_BUDGET_MS", 90_000);
const urlTimeoutMs = posInt("PODCAST_PICK_URL_TIMEOUT_MS", 8_000);

try {
  const pages = await queryAll(apiKey, UNIFIED_DB_ID);

  const sourceUrlsOf = (props) =>
    (propText(props.SourceURLs) ||
      propText(props["Source Article URLs"]) ||
      propText(props["Source URLs"])).trim();

  // Base eligibility: a live (site-visible) Type=analysis article with no
  // podcast yet. "Live" = Status ready OR published — see the header note:
  // the site publishes every row regardless of Status, the cadences write
  // `ready`, and nothing flips ready→published since the GAS L4 batch retired
  // (2026-06-28). draft/archived (and any unknown value) remain excluded.
  const LIVE_STATUSES = new Set(["ready", "published"]);
  const base = pages.filter((p) => {
    const props = p.properties ?? {};
    if (propText(props.Type) !== "analysis") return false;
    if (!LIVE_STATUSES.has(propText(props.Status).trim().toLowerCase())) return false;
    const podStatus = propText(props.podcastStatus).trim().toLowerCase();
    if (podStatus && podStatus !== "none") return false; // already has a podcast in flight/done
    return true;
  });

  // Citable-only: an article with NO SourceURLs cannot become a compliant
  // episode — the script needs a non-empty citation list (C-1; publish-notion
  // exit-2s on empty citations). Being oldest-first, an uncitable article would
  // otherwise permanently block the picker (the whole queue stalls on one
  // un-podcastable row). Skip it so the picker advances to the next citable
  // article. To podcast such an article, add its SourceURLs in Notion.
  const eligible = base
    .filter((p) => sourceUrlsOf(p.properties ?? {}))
    // Oldest first. wf-podcast/stepped-past.ts infers "passed over" from this
    // order; change the two together.
    .sort((a, b) => (a.created_time ?? "").localeCompare(b.created_time ?? ""));

  // Observability (no silent caps — governance-mechanisms.md): surface HOW MANY
  // eligible-but-uncitable rows were skipped, so the perpetually-un-podcast
  // backlog is visible on stderr rather than growing silently.
  const uncitableSkipped = base.length - eligible.length;
  if (uncitableSkipped > 0) {
    console.error(`pick-article.mjs: skipped ${uncitableSkipped} uncitable analysis article(s) with empty SourceURLs — add SourceURLs in Notion to podcast them`);
  }

  if (eligible.length === 0) {
    console.log(JSON.stringify({ skip: true, reason: "no live (ready/published) analysis article with SourceURLs and without a podcast", blocked: [] }));
    process.exit(0);
  }

  const describe = (page) => {
    const props = page.properties ?? {};
    return {
      pageId: page.id,
      slug: propText(props.LegacySlug) || slugFromId(page.id),
      title: propText(props.Title),
      sourceUrls: sourceUrlsOf(props),
      date: propText(props.Date) || (page.created_time ?? "").slice(0, 10),
    };
  };

  // Reachability walk (ML-041): the write guard's own check, one URL at a time.
  const probe = createSourceProbe({
    extractUrls: extractCitationUrls,
    checkUrl: async (url) => {
      const r = await verifyCitationsResolve(url, { timeoutMs: urlTimeoutMs });
      return r.checked[0] ?? { url, ok: false, status: r.reason ?? "unchecked" };
    },
  });

  const { picked, blocked, unprobed, stoppedBy } = await pickFirstReachable(eligible.map(describe), { probe, maxCandidates, budgetMs });

  const blockedOut = blocked.map(({ article, unreachable }) => ({ slug: article.slug, title: article.title, unreachable }));
  for (const b of blockedOut) {
    const detail = b.unreachable.map((u) => `${u.url} (${u.status})`).join(", ") || "no usable URL";
    console.error(`pick-article.mjs: stepped past "${b.title}" (${b.slug}) — source(s) do not resolve: ${detail}. Operator: replace that SourceURL in Notion with a reachable copy to podcast it.`);
  }

  if (picked) {
    console.log(JSON.stringify({ ...picked, blocked: blockedOut }));
    process.exit(0);
  }

  // Nothing to hand out. Tell a real "every remaining article is walled" from
  // an answer that is not one (W-4): a walk cut short, or a dead egress.
  const egressDown = looksLikeEgressFailure(blocked);
  const incomplete = unprobed > 0 || egressDown;
  const why = egressDown
    ? "no source URL got an HTTP response — the runner's network, not the publishers"
    : unprobed > 0
      ? `the walk stopped at ${stoppedBy === "budget" ? `PODCAST_PICK_BUDGET_MS=${budgetMs}` : `PODCAST_PICK_MAX_CANDIDATES=${maxCandidates}`} with ${unprobed} newer article(s) not examined`
      : "every uncovered article has a source that does not resolve";
  console.log(JSON.stringify({
    skip: true,
    reason: `no article handed out: ${why} (${blockedOut.length} blocked)`,
    blocked: blockedOut,
    ...(incomplete ? { incomplete: true } : {}),
  }));
  if (incomplete) {
    console.error(`pick-article.mjs: incomplete answer — ${why}. exit 3`);
    process.exit(3);
  }
  process.exit(0);
} catch (err) {
  console.error(`pick-article.mjs: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(3);
}
