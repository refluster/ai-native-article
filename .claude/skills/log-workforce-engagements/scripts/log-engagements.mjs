#!/usr/bin/env node
// log-workforce-engagements — batch the ad-hoc engagement sink.
//
// Records ONE EXEC row per contributor for a session's work by looping the
// canonical writer (workforce/scripts/record-engagement.mjs) over a rows
// file. It does NOT re-implement the token mint / POST — record-engagement.mjs
// owns that (ADR-0005 / ADR-0009). This wrapper only (1) resolves a reachable
// API base and (2) drives the loop with a per-row report.
//
// Why the API-base resolution matters (the load-bearing lesson):
//   record-engagement.mjs defaults WF_API_BASE to the custom domain
//   https://workforce-api.kohuehara.xyz — which is NOT in a remote Claude
//   Code session's network egress allowlist (POST → "403 Host not in
//   allowlist"). The API Gateway execute-api host IS reachable, so when
//   WF_API_BASE is unset we resolve it from the live stack output
//   (wf-data-plane-{stage} → AgentsApiUrl) using the session's AWS creds
//   (the same creds that are the mint trust gate).
//
// Usage:
//   node .claude/skills/log-workforce-engagements/scripts/log-engagements.mjs \
//     --rows /tmp/engagements.json [--project agent-workforce] [--stage prod] [--dry-run]
//
// rows file = JSON array of objects:
//   [{ "agent": "maya", "skill": "pr-review",
//      "summary": "title-first business sentence", "uri": "https://…",
//      "status": "ok", "project": "agent-workforce" }, …]
//   status defaults to "ok"; project falls back to --project then "agent-workforce".
//
// Panel file (written by outsource-to-workforce/scripts/convene.mjs): the same
// rows inside { participants, project, skill, uri, rows }. Then every
// participant must have exactly one filled row and every row must be fit for a
// public record, or nothing is written.
//
//   --check         validate, print every row in full, write nothing
//   --via actions   write through the workforce-record-engagement workflow, for
//                   a session with no AWS credentials. One dispatch at a time:
//                   the workflow's concurrency group keeps a single pending run
//                   and cancels the others, so a parallel batch loses rows.
//
// Written rows are noted in <rows>.receipt.json and skipped on a re-run: the
// ledger is append-only, so a second write would be a duplicate.
//
// Exit: 0 = every row recorded; 1 = one or more rows failed (the rest still
// ran); 2 = the batch was refused and nothing was written.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { parseRowsFile, rowKey, validateBatch } from "../../../../scripts/lib/engagement-rows.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// .claude/skills/log-workforce-engagements/scripts/ → repo root is 4 up.
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const RECORDER = join(REPO_ROOT, "workforce", "scripts", "record-engagement.mjs");

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const DRY_RUN = process.argv.includes("--dry-run");
const ROWS_FILE = arg("rows");
const DEFAULT_PROJECT = arg("project", "agent-workforce");
const STAGE = arg("stage", "prod");
const CHECK = process.argv.includes("--check");
const VIA = arg("via", "aws");
const REPO = "refluster/ai-native-article";
const WORKFLOW = "workforce-record-engagement.yml";

if (!["aws", "actions"].includes(VIA)) {
  console.error("--via must be aws or actions");
  process.exit(2);
}
if (VIA === "actions" && STAGE !== "prod") {
  console.error("--via actions writes to prod only: the workflow takes no stage");
  process.exit(2);
}

if (!ROWS_FILE) {
  console.error("required: --rows <file.json> (see header for the row shape)");
  process.exit(2);
}

// Resolve a reachable API base once for the whole batch.
function resolveApiBase() {
  if (process.env.WF_API_BASE) return process.env.WF_API_BASE.replace(/\/+$/, "");
  try {
    const url = execFileSync(
      "aws",
      [
        "cloudformation", "describe-stacks",
        "--region", process.env.AWS_REGION || "us-west-2",
        "--stack-name", `wf-data-plane-${STAGE}`,
        "--query", "Stacks[0].Outputs[?OutputKey=='AgentsApiUrl'].OutputValue",
        "--output", "text",
      ],
      { encoding: "utf8" },
    ).trim();
    if (url && url !== "None") return url.replace(/\/+$/, "");
  } catch (err) {
    console.warn(`could not resolve AgentsApiUrl from CloudFormation (${err.message ?? err}); falling back to the custom domain — note it may be egress-blocked in a remote session`);
  }
  return "https://workforce-api.kohuehara.xyz";
}

let batch;
try {
  batch = parseRowsFile(JSON.parse(readFileSync(ROWS_FILE, "utf8")));
} catch (err) {
  console.error(`rows file unreadable: ${ROWS_FILE} — ${err.message ?? err}`);
  process.exit(2);
}
if (batch.rows.length === 0) {
  console.error("rows file must hold at least one row");
  process.exit(2);
}
const rows = batch.rows.map((r) => ({ ...r, project: r.project || DEFAULT_PROJECT, status: r.status || "ok" }));

// A panel file is all or nothing: a missing participant is the failure this
// file exists to prevent, so no partial batch goes out. A bare array keeps its
// original per-row handling below.
if (batch.participants || CHECK) {
  const errors = validateBatch({ participants: batch.participants, rows });
  if (CHECK) {
    for (const r of rows) console.log(`${r.agent} · ${r.skill} · ${r.project} · ${r.status}\n  ${r.summary}\n  ${r.uri || "(no link)"}`);
    console.log("\nThese rows are public: the agents-api serves them without sign-in.");
  }
  if (errors.length > 0) {
    console.error(`\nrefused, nothing written:\n- ${errors.join("\n- ")}`);
    process.exit(2);
  }
  if (CHECK) {
    console.log(`\n${rows.length} row(s) ready.`);
    process.exit(0);
  }
}

const RECEIPT = `${ROWS_FILE}.receipt.json`;
const receipt = existsSync(RECEIPT) ? JSON.parse(readFileSync(RECEIPT, "utf8")) : {};
function noteWritten(r, via) {
  receipt[rowKey(r)] = { agent: r.agent, via, at: new Date().toISOString() };
  writeFileSync(RECEIPT, JSON.stringify(receipt, null, 2) + "\n");
}

function gh(args, input) {
  return execFileSync("gh", ["api", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const listRuns = () =>
  JSON.parse(gh([`repos/${REPO}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`])).workflow_runs;

// Dispatch one row and wait for its run to finish. The run mints the token,
// POSTs and reads the row back, so its success is the proof of the write.
async function recordViaActions(r) {
  const before = listRuns();
  if (before.some((x) => x.status !== "completed")) throw new Error("another recording run is in progress; try again when it is done");
  const lastId = Math.max(0, ...before.map((x) => x.id));
  const inputs = { agent: r.agent, skill: r.skill, project: r.project, status: r.status, summary: r.summary };
  if (r.uri) inputs.uri = r.uri;
  gh(["-X", "POST", `repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, "--input", "-"], JSON.stringify({ ref: "main", inputs }));
  let run;
  for (let waited = 0; waited < 600; waited += 5) {
    await sleep(5000);
    run = listRuns().filter((x) => x.id > lastId).sort((a, b) => a.id - b.id)[0];
    if (run?.status === "completed") break;
  }
  if (!run) throw new Error("dispatched, but no run appeared; look at the workflow before a re-run, or the row may be written twice");
  if (run.status !== "completed") throw new Error(`run not finished after 10 minutes: ${run.html_url}`);
  if (run.conclusion !== "success") throw new Error(`run ${run.conclusion}: ${run.html_url}`);
  return run.html_url;
}

const API_BASE = VIA === "aws" ? resolveApiBase() : null;
console.log(`${API_BASE ? `API base: ${API_BASE}` : `via ${WORKFLOW}`}${DRY_RUN ? "  (dry-run)" : ""}`);

let failed = 0;
for (const [i, r] of rows.entries()) {
  const tag = `[${i + 1}/${rows.length}] ${r.agent} · ${r.skill}`;
  if (!r.agent || !r.skill || !r.summary) {
    console.error(`✗ ${tag}: each row needs agent + skill + summary`);
    failed++;
    continue;
  }
  if (receipt[rowKey(r)]) {
    console.log(`= ${tag}: already recorded ${receipt[rowKey(r)].at}, skipped`);
    continue;
  }
  const args = [
    RECORDER,
    "--agent", r.agent,
    "--skill", r.skill,
    "--project", r.project,
    "--status", r.status,
    "--summary", r.summary,
  ];
  if (r.uri) args.push("--uri", r.uri);
  if (DRY_RUN) {
    console.log(`  [dry-run] ${tag} → "${r.summary.slice(0, 60)}${r.summary.length > 60 ? "…" : ""}"`);
    continue;
  }
  if (VIA === "actions") {
    try {
      const url = await recordViaActions(r);
      noteWritten(r, url);
      console.log(`✓ ${tag} ${url}`);
    } catch (err) {
      failed++;
      console.error(`✗ ${tag}: ${(err.stderr || err.message || String(err)).trim().split("\n").pop()}`);
    }
    continue;
  }
  const res = spawnSync("node", args, {
    encoding: "utf8",
    env: { ...process.env, WF_API_BASE: API_BASE },
  });
  if (res.status === 0) {
    noteWritten(r, "aws");
    console.log(`✓ ${tag}`);
  } else {
    failed++;
    const msg = (res.stderr || res.stdout || "").trim().split("\n").pop();
    console.error(`✗ ${tag}: ${msg}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} of ${rows.length} row(s) failed.`);
  process.exit(1);
}
console.log(DRY_RUN ? "\nDry run complete." : `\nLogged ${rows.length} engagement(s).`);
