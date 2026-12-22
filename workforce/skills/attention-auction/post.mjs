#!/usr/bin/env node
// attention-auction/post.mjs — deterministic write for the "attention-auction" Cadence,
// invoked by the CCR agent-runner AFTER it has *generated* the content. The LLM
// owns the judgment (body / structured fields); this script owns the
// structurally-exact write so the failure class "LLM hand-edits JSON and
// guesses the schema wrong" cannot recur. Modeled on
// workforce/skills/feed-post/post-feed.mjs — the canonical Cadence write.
//
// It POSTs to an authenticated endpoint with the project-scoped credential
// injected per-fire (credentials['workforce.feed_write_token']). The script does NOT
// touch the repo, does NOT open a PR — the write lands directly in the backing
// store. No human approval gate.
//
// Body is read from a FILE (not an arg) so multi-line / Unicode prose can't be
// mangled by shell quoting. The write CREDENTIAL is injected per-fire; the
// endpoint URL is NOT a secret and is the single source of truth right here.
//
// Usage:
//   FEED_WRITE_TOKEN=<from credentials['workforce.feed_write_token']> \
//     node workforce/skills/attention-auction/post.mjs \
//       --agent <slug> --body-file /tmp/body.md [--skill-version 0.1.0]
//
// Exit codes:
//   0  — written (HTTP 2xx)
//   1  — bad args / env / body-file unreadable
//   2  — endpoint rejected (HTTP 401 auth / 422 validation), read-back mismatch,
//        or a slip with a blank Owner/Due/Settlement/Falsification while the
//        slip gate is in enforce mode (ADR-0052 §2; from 2027-01-18)
//   3  — network / unexpected error

import { ensureProxyAwareEntry } from "../../../scripts/lib/proxy-bootstrap.mjs";
ensureProxyAwareEntry(import.meta.url);

import { readFileSync } from "node:fs";
import { checkSlips, gateMode } from "../../../scripts/lib/slip-fields.mjs";

// Single source of truth for this Cadence's write endpoint. Override with
// FEED_WRITE_TOKEN_API_URL only for non-prod / dev stages.
const DEFAULT_API_URL = "https://sjhikazsf9.execute-api.us-west-2.amazonaws.com/prod/feed";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

// W-4 read-back, ported from feed-post/post-feed.mjs (ML-035/ML-028; see #546).
// A 2xx proves the endpoint accepted *a* body — not that it accepted *ours*. A
// batched CCR fire runs many tasks in ONE session on ONE filesystem
// (agent-runner.md, "Fire payload — batched tasks"), so a sibling task that
// overwrites --body-file between our readFileSync and this POST publishes ITS
// prose under OUR slug, and the script still exits 0. That is exactly the
// silent degradation C-4 forbids, and it is not theoretical: the identical
// race published wrong content under 4 agents' slugs on the 2026-08-17 fire
// alone (the sibling `feed-post`/`daily-research` cadences).
// Returns null when verified, or a human-readable mismatch string.
async function verifyReadBack(createdText, sentBody, feedUrl, slug) {
  let postId;
  try {
    postId = JSON.parse(createdText).post_id;
  } catch {
    return `read-back: 2xx response was not JSON, cannot verify: ${createdText.slice(0, 200)}`;
  }
  if (!postId) return `read-back: 2xx response carried no post_id: ${createdText.slice(0, 200)}`;

  // GET /feed/{post_id} is partitioned by AGENT#, so the slug is required.
  const detailUrl = `${feedUrl.replace(/\/+$/, "")}/${encodeURIComponent(postId)}?agent_slug=${encodeURIComponent(slug)}`;
  let res;
  try {
    res = await fetch(detailUrl, { headers: { accept: "application/json" } });
  } catch (err) {
    return `read-back: GET ${detailUrl} failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (!res.ok) return `read-back: GET ${detailUrl} returned HTTP ${res.status}`;

  const detail = await res.json().catch(() => null);
  if (!detail || typeof detail.body !== "string") {
    return `read-back: detail response for ${postId} carried no body`;
  }
  if (detail.agent_slug !== slug) {
    return `read-back MISMATCH: post ${postId} is attributed to "${detail.agent_slug}", not "${slug}"`;
  }
  // createPost() trims before persisting, so compare trimmed.
  if (detail.body.trim() !== sentBody.trim()) {
    return (
      `read-back MISMATCH: post ${postId} does not carry the body this run sent — ` +
      `another concurrent task very likely overwrote --body-file. ` +
      `Published head: ${JSON.stringify(detail.body.slice(0, 120))}`
    );
  }
  return null;
}

const apiUrl = process.env["FEED_WRITE_TOKEN_API_URL"] || DEFAULT_API_URL;
const token = process.env["FEED_WRITE_TOKEN"];
const agent = arg("agent");
const bodyFile = arg("body-file");
const skillVersion = arg("skill-version");

if (!token) { console.error("post.mjs: FEED_WRITE_TOKEN env var is required (from credentials['workforce.feed_write_token'])"); process.exit(1); }
if (!agent) { console.error("post.mjs: --agent <slug> is required"); process.exit(1); }
if (!bodyFile) { console.error("post.mjs: --body-file <path> is required"); process.exit(1); }
if (apiUrl.startsWith("TODO_")) { console.error("post.mjs: DEFAULT_API_URL is still a scaffold placeholder — set the real endpoint"); process.exit(1); }

let body;
try {
  body = readFileSync(bodyFile, "utf8");
} catch (err) {
  console.error(`post.mjs: cannot read --body-file "${bodyFile}": ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

// W-1 editorial guard (client side; the endpoint should re-run it server side).
// A degraded body fails loud here rather than landing on the backing store.
const ARTEFACTS = ["as an ai", "i apologize", "i'm sorry", "certainly!", "sure, ", "here is the", "here's the"];
const head = body.trimStart().slice(0, 50).toLowerCase();
if (body.trim().length === 0) { console.error("post.mjs: body is empty (W-1)"); process.exit(1); }
if (ARTEFACTS.some((a) => head.startsWith(a))) { console.error(`post.mjs: body opens with an LLM-failure artefact (W-1): "${head}"`); process.exit(1); }

// Slip gate (ADR-0052 §2, ADR-0055 §1): every `### Slip` block must carry a
// non-blank Owner, Due (YYYY-MM-DD), Settlement and Falsification. Warn-only
// until 2027-01-18, then a blank field is a hard reject. Shared with the other
// five nightly-loop skills via scripts/lib/slip-fields.mjs so the rule has one
// implementation (gate-compiler owns proposals to change it; Board approves).
{
  const { slips, problems } = checkSlips(body);
  if (problems.length > 0) {
    const mode = gateMode();
    const msg = `post.mjs: slip gate (${mode}): ${problems.join("; ")}`;
    if (mode === "enforce") { console.error(msg); process.exit(2); }
    console.error(msg + " — warn-only until 2027-01-18, posting anyway");
  } else {
    console.error(`post.mjs: slip gate ok — ${slips} slip(s)`);
  }
}

// POST /feed requires a `kind` from the Epic-011 set {reflection, friction,
// improvement, observation}. A nightly decision board reports the open decision surface as seen — always an observation. The constant lives
// here (the deterministic layer) so the LLM cannot mis-tag it.
const payload = { agent_slug: agent, kind: "observation", body };
if (skillVersion) payload.skill_version = skillVersion;

console.error(`post.mjs: POST ${apiUrl}`);

try {
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => "");
  if (res.status >= 200 && res.status < 300) {
    const mismatch = await verifyReadBack(text, body, apiUrl, agent);
    if (mismatch) {
      console.error(`post.mjs: ${mismatch}`);
      process.exit(2);
    }
    console.log(`post.mjs: written + read-back verified — ${text}`);
    process.exit(0);
  }
  if (res.status === 401 || res.status === 422) {
    console.error(`post.mjs: rejected (HTTP ${res.status}): ${text.slice(0, 400)}`);
    process.exit(2);
  }
  console.error(`post.mjs: unexpected HTTP ${res.status}: ${text.slice(0, 400)}`);
  process.exit(3);
} catch (err) {
  console.error(`post.mjs: fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(3);
}
