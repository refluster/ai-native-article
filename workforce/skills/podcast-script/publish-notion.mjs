#!/usr/bin/env node
// Deterministic podcast-script writer — invoked by the CCR agent-runner after
// it has *generated* the narration script + the source citations. The LLM owns
// the judgment (the spoken-word script, the citation list); this script owns
// the structurally-exact Notion write so the failure class "LLM hand-edits the
// page JSON and guesses the schema wrong" cannot recur. Same shape as
// article-level2/publish-notion.mjs, with two differences:
//
//   1. It UPDATES an existing article page (PATCH /pages/{page_id}) rather than
//      creating one — the script attaches to the article it adapts (C-2: the
//      article's Notion page stays the source of truth).
//   2. It adds a CITATION GUARD: the mechanical implementation of the team's
//      mandatory-citation policy (Idris / ADR-0016) — exit 2, never publish
//      an uncited derivative. Two checks, both mechanical:
//        a) non-empty/non-whitespace (the original check), and
//        b) every URL named in the citations text actually resolves
//           (scripts/lib/citation-urls.mjs) — added by issue #673, which
//           found the (a)-only guard passes on a single stray character.
//        c) the script does not copy a verbatim run of >= 80 chars from a cited
//           source (scripts/lib/source-overlap.mjs, front 1; issue #673 slice 2).
//      What this guard does NOT verify, mechanically or otherwise (issue
//      #673 item 2 — a green verdict should name its own scope): that a
//      citation *supports* the claim it is attached to (a semantic call,
//      the generating LLM's judgement, not a script's); or that a
//      platform's terms haven't since moved out from under an old citation
//      (item 3, a recurring watch, not a one-time write-time check).
//
// Properties written (Story 4 schema — operator pre-creates them):
//   podcastScript  (rich_text)  ← the narration script, chunked ≤2000-char/item
//   podcastSources (rich_text)  ← the source citations (mandatory, non-empty)
//   podcastStatus  (select)     ← "script-ready"
//
// W-1 (editorial integrity): refuses an empty/too-short script, an LLM-failure
// prelude, or a script whose last line looks cut off mid-content (the canonical
// scripts/lib/truncation.mjs heuristic) — failing loud (exit 2) rather than
// attaching a degraded script. The audio step (Story 5) only picks up
// script-ready pages, so the guard must fire here, per-episode.
//
// NOTION_API_KEY comes from the task's injected
// credentials["notion.integration_token"].apiKey.
//
// Usage:
//   NOTION_API_KEY="<apiKey>" \
//     node workforce/skills/podcast-script/publish-notion.mjs \
//       --page-id <article notion page id, from pick-article.mjs> \
//       --script-file /tmp/script.md \
//       --citations-file /tmp/citations.txt \
//       [--status script-ready]
//
// Exit codes:
//   0  — page updated (podcastStatus=script-ready)
//   1  — bad args / env / file unreadable
//   2  — W-1 editorial guard failed (empty/short/truncated script, artefact
//        prelude) OR citation guard failed (empty citations, or a cited URL
//        does not resolve) OR 401/403 auth
//   3  — Notion API error / network error

import { ensureProxyAwareEntry } from "../../../scripts/lib/proxy-bootstrap.mjs";
ensureProxyAwareEntry(import.meta.url);

import { readFileSync } from "node:fs";
import { isTruncatedMarkdown, lastNonEmptyLine } from "../../../scripts/lib/truncation.mjs";
import { verifyCitationsResolve } from "../../../scripts/lib/citation-urls.mjs";
import { fetchSourceBody } from "../../../scripts/lib/source-fetch.mjs";
import { OVERLAP_MIN_CHARS, checkSourceOverlap, overlapFrontReport } from "../../../scripts/lib/source-overlap.mjs";
import { assembleFrontStates, citationFrontReport, llmFrontReport, scopedVerdict } from "../../../scripts/lib/rights-scope.mjs";

const NOTION_VERSION = "2022-06-28";
const NOTION_API = "https://api.notion.com/v1";
// A ~10-minute single-narrator script is several thousand chars; anything
// shorter than this floor is almost certainly truncated/empty (C-1).
const MIN_SCRIPT_CHARS = 600;
const ARTEFACT_PRELUDE =
  /^\s*(as an ai|here is|here's|i apologize|i'm sorry|certainly!|sure,|of course)/i;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

const apiKey = process.env.NOTION_API_KEY;
const pageId = arg("page-id");
const scriptFile = arg("script-file");
const citationsFile = arg("citations-file");
const complianceFile = arg("compliance-file"); // optional: Idris's compliance verdict
const status = arg("status") ?? "script-ready";

const VALID_STATUS = new Set(["none", "script-ready", "approved", "audio-ready", "published"]);

if (!apiKey) { console.error("publish-notion.mjs: NOTION_API_KEY env var is required (from credentials['notion.integration_token'].apiKey)"); process.exit(1); }
if (!pageId) { console.error("publish-notion.mjs: --page-id <notion page id> is required (from pick-article.mjs)"); process.exit(1); }
if (!scriptFile) { console.error("publish-notion.mjs: --script-file <path> is required"); process.exit(1); }
if (!citationsFile) { console.error("publish-notion.mjs: --citations-file <path> is required"); process.exit(1); }
if (!VALID_STATUS.has(status)) {
  console.error(`publish-notion.mjs: --status must be one of ${[...VALID_STATUS].join("|")} (got "${status}")`);
  process.exit(1);
}

function readFileOrDie(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    console.error(`publish-notion.mjs: cannot read ${label} "${path}": ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const script = readFileOrDie(scriptFile, "--script-file");
const citations = readFileOrDie(citationsFile, "--citations-file");

// ── Citation guard (mandatory-citation policy — Idris / ADR-0016) ───────────
// An empty or whitespace-only citations file is a hard fail: a podcast derived
// from third-party news must carry its sources, mechanically, every episode.
if (citations.trim().length === 0) {
  console.error("publish-notion.mjs: --citations-file is empty — refusing to attach an uncited podcast script (mandatory-citation guard, ADR-0016). exit 2");
  process.exit(2);
}

// Issue #673: a non-empty citations file previously passed on a single stray
// character, citing nothing checkable. Every URL named in the citations must
// actually resolve — this is the mechanical half of the policy; whether a
// citation *supports* the claim it backs stays a judgement call the script
// cannot make (see the file header).
const citationCheck = await verifyCitationsResolve(citations);
if (!citationCheck.ok) {
  console.error(`publish-notion.mjs: citation guard failed — ${citationCheck.reason} (mandatory-citation policy, ADR-0016 + issue #673). exit 2`);
  process.exit(2);
}

// Issue #673 slice 2 (front 1, reproduction): compare the script to the text of
// each cited source. A verbatim run of >= minChars characters is a rights
// failure -> exit 2. A source that cannot be fetched (bot wall, PDF too thin)
// is NOT treated as clean: it is reported as not compared, which keeps front 1
// out of the "fully machine-examined" count.
const overlapMinChars = Number(process.env.WF_OVERLAP_MIN_CHARS ?? OVERLAP_MIN_CHARS);
if (!Number.isInteger(overlapMinChars) || overlapMinChars < 1) {
  console.error(`publish-notion.mjs: WF_OVERLAP_MIN_CHARS must be a positive integer (got "${process.env.WF_OVERLAP_MIN_CHARS}")`);
  process.exit(1);
}
const fetchedSources = await Promise.all(
  citationCheck.checked.map(async ({ url }) => {
    const body = await fetchSourceBody(url).catch(() => ({ ok: false }));
    return { url, text: body.ok ? body.text : null };
  }),
);
const overlapCheck = checkSourceOverlap(script, fetchedSources, { minChars: overlapMinChars });
if (!overlapCheck.ok) {
  console.error(`publish-notion.mjs: source-overlap guard failed — ${overlapCheck.reason} (front 1 reproduction, issue #673). exit 2`);
  process.exit(2);
}

// ── W-1 editorial guards on the script (fail loud, do not attach) ───────────
const trimmed = script.trim();
if (trimmed.length < MIN_SCRIPT_CHARS) {
  console.error(`publish-notion.mjs: script is ${trimmed.length} chars (< ${MIN_SCRIPT_CHARS}) — refusing to attach a truncated/empty script (W-1)`);
  process.exit(2);
}
if (ARTEFACT_PRELUDE.test(trimmed.slice(0, 50))) {
  console.error("publish-notion.mjs: script opens with an LLM-failure prelude — refusing to attach (W-1)");
  process.exit(2);
}
if (isTruncatedMarkdown(trimmed)) {
  console.error(`publish-notion.mjs: script looks cut off mid-content (last line: "${lastNonEmptyLine(trimmed)}") — refusing to attach a truncated script (W-1)`);
  process.exit(2);
}

// Notion rich_text: each text object's content is capped at 2000 chars. A long
// script is chunked across multiple objects in the same property so NOTHING is
// dropped (silent truncation would be the exact C-1 failure we guard against).
function richTextChunks(str) {
  const MAX = 2000;
  const out = [];
  for (let i = 0; i < str.length; i += MAX) {
    out.push({ type: "text", text: { content: str.slice(i, i + MAX) } });
  }
  // Notion caps a property's rich_text array at 100 objects (200k chars) — far
  // beyond any plausible script; assert rather than silently drop.
  if (out.length > 100) {
    console.error(`publish-notion.mjs: ${str.length} chars exceeds the 100×2000 Notion rich_text property limit — split the episode (W-1, fail loud)`);
    process.exit(2);
  }
  return out;
}

const properties = {
  podcastScript: { rich_text: richTextChunks(trimmed) },
  podcastSources: { rich_text: richTextChunks(citations.trim()) },
  // podcastStatus is a Notion `status`-type property (operator-created), not a
  // select — write the status shape.
  podcastStatus: { status: { name: status } },
};

// Idris's compliance verdict — no-verbatim-reproduction + citation-completeness
// check the operator reads before approving. Written to the `complianceVerdict`
// text property alongside the script. Issue #673 item 2: the verdict always
// carries a code-rendered scope trailer ("N of 7 fronts"), computed from the
// per-front state of the checks this script actually ran, so the green mark
// never claims wider assurance than the gate implements. It is written even
// when no --compliance-file was given (then it says no LLM verdict was supplied).
let llmVerdict = "";
if (complianceFile) {
  try { llmVerdict = readFileSync(complianceFile, "utf8").trim(); }
  catch (err) { console.error(`publish-notion.mjs: cannot read --compliance-file "${complianceFile}": ${err instanceof Error ? err.message : String(err)}`); process.exit(1); }
}
// Each check reports its own front; the citation guard above exits 2 unless it
// passed, so reaching here means it ran and held. Front 1 is only reported when
// an LLM verdict exists. Every other front has no check and stays not-examined.
const frontReports = {
  4: citationFrontReport(citationCheck.checked.length, citationCheck.checked.filter((c) => c.via === "reader").length),
};
// Front 1: the script-vs-source comparison when it ran on any source; otherwise
// (nothing fetchable) fall back to the LLM's self-attested verdict, uncounted.
const overlapReport = overlapFrontReport(overlapCheck, overlapMinChars);
if (overlapReport) frontReports[1] = overlapReport;
else if (llmVerdict) frontReports[1] = llmFrontReport();
properties.complianceVerdict = {
  rich_text: richTextChunks(
    scopedVerdict(llmVerdict, assembleFrontStates(frontReports)),
  ),
};

try {
  const res = await fetch(`${NOTION_API}/pages/${pageId}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "notion-version": NOTION_VERSION,
      "content-type": "application/json",
    },
    body: JSON.stringify({ properties }),
  });
  const text = await res.text().catch(() => "");
  if (res.ok) {
    console.log(
      `publish-notion.mjs: updated page ${pageId} — podcastStatus=${status}, script ${trimmed.length} chars, ` +
        `citations ${citations.trim().length} chars, ${citationCheck.checked.length}/${citationCheck.checked.length} cited URL(s) resolved. ` +
        `Not verified: citation-supports-claim (semantic), post-contract platform-terms drift (issue #673 items 2-3).`,
    );
    process.exit(0);
  }
  if (res.status === 401 || res.status === 403) {
    console.error(`publish-notion.mjs: auth rejected (HTTP ${res.status}) — project credential bag misconfigured: ${text.slice(0, 400)}`);
    process.exit(2);
  }
  console.error(`publish-notion.mjs: Notion API error (HTTP ${res.status}): ${text.slice(0, 400)}`);
  process.exit(3);
} catch (err) {
  console.error(`publish-notion.mjs: fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(3);
}
