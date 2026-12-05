#!/usr/bin/env node
// podcast-publish / publish — the audio-ready → published transition. Triggers
// the deterministic wf-podcast Lambda's /podcast/publish route, which flips up
// to 5 oldest `audio-ready` episodes to `published` and rebuilds the RSS feed
// (enclosure = the public MP3, <description> = Celeste's podcastShowNotes + the
// mandatory citations). No judgment here — the show-notes framing is a Notion
// parameter Celeste's cadence sets beforehand; this only executes the transition.
//
// Auth is IAM (SigV4) — run from CI (OIDC) or by the operator, same pattern as
// synthesize.mjs. The CCR cadence never runs this (Notion-only, no AWS). No new
// credential type.
//
// Usage:
//   aws-vault exec <profile> -- node workforce/skills/podcast-publish/publish.mjs
//
// After a successful publish it reads the `stall` verdict the route returns
// and exits 4 when the queue is stalled: analysis articles have waited the
// Lambda's PODCAST_STALL_DAYS (default 4) or more with no script in flight and
// nothing published this run (ML-041). The rule itself lives in ONE place,
// workforce/lambdas/wf-podcast/stall.ts — the same verdict raises the operator
// notification there — so this script only reads it. The publish itself has
// already happened and stands. Scripts waiting for approval are printed as a
// warning.
//
// Env: WF_PODCAST_API_BASE (default prod execute-api), AWS_REGION (us-west-2).
//
// Exit codes: 0 published (JSON carries published[] + feedUrl), 1 missing
// creds or bad env, 2 Lambda 4xx, 3 Lambda 5xx / network / unreadable response
// (fail loud), 4 published but the queue is stalled.

import { spawnSync } from "node:child_process";

const API_BASE = (
  process.env.WF_PODCAST_API_BASE ??
  "https://sjhikazsf9.execute-api.us-west-2.amazonaws.com/prod"
).replace(/\/+$/, "");
const REGION = process.env.AWS_REGION ?? "us-west-2";

const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = process.env;
if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
  console.error("publish.mjs: AWS credentials missing — run under CI OIDC / aws-vault (the route is IAM-authorized)");
  process.exit(1);
}

const args = [
  "-sS", "-X", "POST", "-H", "content-type: application/json", "-w", "\n%{http_code}",
  `${API_BASE}/podcast/publish`,
  "--aws-sigv4", `aws:amz:${REGION}:execute-api`,
  "--user", `${AWS_ACCESS_KEY_ID}:${AWS_SECRET_ACCESS_KEY}`,
];
if (AWS_SESSION_TOKEN) args.push("-H", `x-amz-security-token: ${AWS_SESSION_TOKEN}`);
args.push("--data-binary", "{}");

const res = spawnSync("curl", args, { encoding: "utf8" });
if (res.status !== 0) { console.error(`publish.mjs: curl failed: ${res.stderr}`); process.exit(3); }
const out = res.stdout;
const nl = out.lastIndexOf("\n");
const status = Number(out.slice(nl + 1));
console.log(out.slice(0, nl));
if (status >= 200 && status < 300) {
  let body;
  try {
    body = JSON.parse(out.slice(0, nl));
  } catch (err) {
    console.error(`publish.mjs: HTTP ${status} but the response is not JSON (${err.message})`);
    process.exit(3);
  }
  const verdict = body.stall;
  const known = new Set(["ok", "awaiting-approval", "stalled"]);
  if (!verdict || typeof verdict !== "object" || !known.has(verdict.state)) {
    // A Lambda deployed before the verdict field: say so rather than pass silently.
    console.error("::warning title=Podcast queue::the publish response carries no stall verdict; stall check not run");
    process.exit(0);
  }
  if (verdict.state === "stalled") {
    console.error(`::error title=Podcast queue stalled::${verdict.message}`);
    process.exit(4);
  }
  const level = verdict.state === "ok" ? "notice" : "warning";
  console.error(`::${level} title=Podcast queue::${verdict.message}`);
  process.exit(0);
}
if (status >= 400 && status < 500) { console.error(`publish.mjs: HTTP ${status}`); process.exit(2); }
console.error(`publish.mjs: HTTP ${status} (fail loud)`);
process.exit(3);
