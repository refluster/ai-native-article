// citation-urls.mjs — "does every cited source actually resolve?" for a
// plain-text citation list (one source per line — title + URL).
//
// Issue #673: the podcast pipeline's mandatory-citation guard
// (podcast-script/publish-notion.mjs) checked exactly one thing — that the
// citations file was non-empty. A single stray character passed. This module
// adds the mechanical half of what the issue asks for: every URL named in the
// citations must resolve over the network. It does NOT verify that a citation
// supports the claim it is attached to (a semantic judgement, still the
// generating LLM's job, not a mechanical gate's) or that a platform's terms
// haven't since changed underneath an old citation (issue #673 item 3, a
// recurring watch, not a one-shot check at write time) — callers should state
// that scope explicitly alongside a passing verdict, per the issue's item 2
// ("the green verdict should say what it did not check").
//
// Kept host-agnostic and dependency-free like source-fetch.mjs, and reaching a
// source the same way the body fetch does (ML-041 (c), operator decision
// 2026-12-07): browser-like headers, HEAD first (cheap, no body download), GET
// when HEAD gets anything but a 2xx, and — only when the publisher refuses the
// request itself (401/403/429) or no HTTP answer comes back — the same
// r.jina.ai reader fetchSourceBody falls back to. Before this the guard sent a
// bare HEAD with no user agent, so a publisher's bot wall (TechCrunch, AP,
// Gartner, Axios) read as a dead link and the article behind it was stepped
// past on every fire while the body fetch read the same page fine. A 404/410
// is still a dead link: the reader is never asked to vouch for it, and a
// reader answer that relays an origin error ("Target URL returned error") is
// not a resolution either.

import { ensureProxyAwareEntry } from "./proxy-bootstrap.mjs";
ensureProxyAwareEntry(import.meta.url);

import { REQUEST_HEADERS } from "./source-fetch.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
// Trailing punctuation a sentence/markdown wraps a URL in, never part of it.
// ')' is deliberately absent here — see the balance check below, because a
// URL can legitimately end in its own ')' (e.g. a Wikipedia
// `.../wiki/Foo_(bar)` link) and a blind strip would truncate it.
const TRAILING_PUNCT = /[.,;:!?\]}'"]+$/;

/** Pull every http(s) URL out of free-form citation text, de-duplicated and
 *  stripped of trailing sentence punctuation a URL regex over-captures. */
export function extractCitationUrls(text) {
  const matches = text.match(/https?:\/\/[^\s<>"']+/g) ?? [];
  const cleaned = matches.map((u) => {
    let url = u.replace(TRAILING_PUNCT, "");
    // A trailing ')' is ambiguous: strip it only while it is NOT balanced by
    // an earlier '(' inside the URL itself — i.e. it's the sentence's
    // closing paren ("(see https://x.com/a)"), not part of the URL's path.
    while (url.endsWith(")") && (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) {
      url = url.slice(0, -1);
    }
    return url;
  });
  return [...new Set(cleaned)];
}

// adr-0022/pr-autopilot review of #673's own PR (`wf:dario`, A1): a CCR
// session's outbound network goes through the agent proxy
// (workforce/docs — root CLAUDE.md "Remote-session network allowlist"), and a
// host the org's egress policy denies fails a HEAD/GET with the exact same
// bare connection error a genuinely dead URL produces — `fetch` gives no
// `res.status` to tell them apart (verified empirically against this repo's
// own proxy: both surface as `TypeError: fetch failed`). The one place that
// *does* know which of the two happened is the proxy's own local status
// endpoint (`$HTTPS_PROXY/__agentproxy/status` → `recentRelayFailures[]`,
// keyed by host, kind `connect_rejected`). This best-effort probe is not a
// certainty (the proxy's own `detail` string says "policy denial or upstream
// failure" — it cannot always tell the two apart either), but it is strictly
// more diagnostic signal than the bare `TypeError` an operator saw before,
// so a `pr-remediate`/exit-2 log reader is pointed at "check the egress
// policy" rather than "re-verify a citation that may have been fine all
// along". Injectable (`probeProxyBlock`) so tests stay network-free.
async function defaultProxyBlockProbe(url, { withinMs = 30_000 } = {}) {
  const proxyBase = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxyBase) return null; // no agent proxy in this environment (local dev, CI, Lambda)
  let host;
  try {
    host = new URL(url).host;
  } catch {
    return null;
  }
  try {
    const statusUrl = `${String(proxyBase).replace(/\/+$/, "")}/__agentproxy/status`;
    const res = await fetch(statusUrl, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const status = await res.json();
    const now = Date.now();
    const hit = (Array.isArray(status?.recentRelayFailures) ? status.recentRelayFailures : []).find((f) => {
      const sameHost = String(f?.host ?? "").split(":")[0] === host;
      const recent = Number.isFinite(now - Date.parse(f?.ts ?? "")) && now - Date.parse(f?.ts ?? "") <= withinMs;
      return sameHost && recent && f?.kind === "connect_rejected";
    });
    return hit?.detail ?? null;
  } catch {
    return null; // best-effort diagnostic only — a failed probe must never fail the citation check itself
  }
}

// Statuses that say "this publisher refused the request", not "this page does
// not exist": the cases a bot wall produces and a reader can see past.
const REFUSED = new Set([401, 403, 429]);
// The reader relays an origin failure inside an otherwise ordinary answer.
const READER_RELAYED_ERROR = /Target URL returned error|AbuseAlleviationError|"status"\s*:\s*40305/;

const isTimeout = (err) => err?.name === "AbortError" || err?.name === "TimeoutError";

async function request(fetchImpl, url, method, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { method, redirect: "follow", headers: REQUEST_HEADERS, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Does the r.jina.ai reader reach `url`? A 2xx whose body carries no relayed
 *  origin error counts; anything else (including a throw) does not. */
async function readerReaches(url, { timeoutMs, fetchImpl }) {
  try {
    const res = await request(fetchImpl, `https://r.jina.ai/${encodeURI(url)}`, "GET", timeoutMs);
    if (!res.ok) return false;
    const body = typeof res.text === "function" ? await res.text().catch(() => "") : "";
    return body.trim().length > 0 && !READER_RELAYED_ERROR.test(body);
  } catch {
    return false;
  }
}

async function resolves(url, { timeoutMs, fetchImpl, probeProxyBlock = defaultProxyBlockProbe }) {
  let res;
  try {
    res = await request(fetchImpl, url, "HEAD", timeoutMs);
    if (!res.ok) {
      // Many servers reject or mis-answer HEAD (405/501, but also a bot wall
      // that only lets a GET through); GET is the honest second look.
      res = await request(fetchImpl, url, "GET", timeoutMs);
    }
  } catch (err) {
    if (await readerReaches(url, { timeoutMs, fetchImpl })) return { url, ok: true, status: 200, via: "reader" };
    if (isTimeout(err)) return { url, ok: false, status: "timeout" };
    // The probe is a best-effort diagnostic add-on, not part of the check
    // itself — a broken/throwing probe (custom or default) must still leave
    // the citation gate's own verdict intact, just without the extra detail.
    const proxyDetail = await probeProxyBlock(url).catch(() => null);
    if (proxyDetail) {
      return { url, ok: false, status: `network-policy-block, not a confirmed dead link (agent proxy: ${proxyDetail})` };
    }
    return { url, ok: false, status: `error: ${err?.message ?? err}` };
  }
  if (res.ok) return { url, ok: true, status: res.status, via: "direct" };
  if (REFUSED.has(res.status) && (await readerReaches(url, { timeoutMs, fetchImpl }))) {
    return { url, ok: true, status: res.status, via: "reader" };
  }
  // Keep the publisher's own numeric status: podcast-queue.mjs reads a number
  // as "the source answered", which separates a bad source from bad egress.
  return { url, ok: false, status: res.status };
}

/**
 * Verify every URL cited in `text` actually resolves.
 *
 * @returns {Promise<{
 *   ok: boolean,
 *   reason?: string,
 *   checked: Array<{url: string, ok: boolean, status: number|string, via?: "direct"|"reader"}>,
 * }>}
 */
export async function verifyCitationsResolve(
  text,
  { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, probeProxyBlock = defaultProxyBlockProbe } = {},
) {
  const urls = extractCitationUrls(text);
  if (urls.length === 0) {
    return { ok: false, reason: "no citation URL found in the citations text", checked: [] };
  }
  const checked = await Promise.all(urls.map((u) => resolves(u, { timeoutMs, fetchImpl, probeProxyBlock })));
  const failed = checked.filter((c) => !c.ok);
  if (failed.length > 0) {
    const detail = failed.map((c) => `${c.url} (${c.status})`).join(", ");
    return { ok: false, reason: `${failed.length}/${checked.length} citation URL(s) do not resolve: ${detail}`, checked };
  }
  return { ok: true, checked };
}
