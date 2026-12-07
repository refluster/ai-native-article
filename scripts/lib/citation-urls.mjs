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

import { REQUEST_HEADERS, classifyJinaResponse, readerUrl } from "./source-fetch.mjs";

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
// A 2xx reader answer that is not the page: a relayed origin failure, or the
// reader's own note that it hit a challenge page. (The anonymous-access block
// is classified by classifyJinaResponse, shared with fetchSourceBody.)
const READER_NOT_THE_PAGE = /Target URL returned error|requiring CAPTCHA/i;
// One retry for a throttled reader, if the URL's deadline leaves room.
const READER_RETRY_MS = 1_500;

// Deliberate differences from fetchSourceBody: a 404/410 never goes to the
// reader (the guard must not let a reader vouch for a dead page); the reader's
// answer needs to be the page, not a groundable body (resolution, not
// grounding — that is the body fetch's job); and everything for one URL runs
// under ONE deadline (timeoutMs), body reads included, so a caller's per-URL
// bound (pick-article.mjs) still holds with three legs.

const isTimeout = (err) => err?.name === "AbortError" || err?.name === "TimeoutError";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

function request(fetchImpl, url, method, signal) {
  return abortable(fetchImpl(url, { method, redirect: "follow", headers: REQUEST_HEADERS, signal }), signal);
}

/** Ask the r.jina.ai reader for `url` within the URL's deadline.
 *  @returns {Promise<"reached"|"throttled"|"anon-blocked"|"not-the-page"|string>} */
async function askReader(url, { fetchImpl, signal, deadline }) {
  let verdict = "error";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      if (deadline - Date.now() < READER_RETRY_MS * 2) break;
      await sleep(READER_RETRY_MS);
    }
    try {
      const res = await request(fetchImpl, readerUrl(url), "GET", signal);
      const body = typeof res.text === "function" ? await abortable(res.text(), signal).catch((e) => {
        if (isTimeout(e)) throw e;
        return "";
      }) : "";
      if (res.ok) {
        if (body.trim().length > 0 && !READER_NOT_THE_PAGE.test(body)) return "reached";
        verdict = "not-the-page";
        break;
      }
      const kind = classifyJinaResponse(res.status, body);
      verdict = kind === "final" ? `refused ${res.status}` : kind;
      if (kind !== "throttled") break;
    } catch (err) {
      verdict = isTimeout(err) ? "timeout" : "error";
      break;
    }
  }
  return verdict;
}

async function resolves(url, { timeoutMs, fetchImpl, probeProxyBlock = defaultProxyBlockProbe }) {
  // One deadline for every leg of this URL (HEAD, GET, the reader and its
  // body), as the single controller before the reader leg was.
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = controller.signal;
  try {
    let res;
    try {
      res = await request(fetchImpl, url, "HEAD", signal);
      if (!res.ok) {
        // Many servers reject or mis-answer HEAD (405/501, but also a bot
        // wall that only lets a GET through); GET is the honest second look.
        res = await request(fetchImpl, url, "GET", signal);
      }
    } catch (err) {
      if (isTimeout(err)) return { url, ok: false, status: "timeout" };
      const direct = `error: ${err?.message ?? err}`;
      const reader = await askReader(url, { fetchImpl, signal, deadline });
      if (reader === "reached") return { url, ok: true, status: direct, via: "reader" };
      // The probe is a best-effort diagnostic add-on, not part of the check
      // itself — a broken/throwing probe (custom or default) must still leave
      // the citation gate's own verdict intact, just without the extra detail.
      const proxyDetail = await probeProxyBlock(url).catch(() => null);
      if (proxyDetail) {
        return { url, ok: false, status: `network-policy-block, not a confirmed dead link (agent proxy: ${proxyDetail})`, reader };
      }
      return { url, ok: false, status: direct, reader };
    }
    if (res.ok) return { url, ok: true, status: res.status, via: "direct" };
    if (!REFUSED.has(res.status)) return { url, ok: false, status: res.status };
    const reader = await askReader(url, { fetchImpl, signal, deadline });
    if (reader === "reached") return { url, ok: true, status: res.status, via: "reader" };
    // Keep the publisher's own numeric status: podcast-queue.mjs reads a
    // number as "the source answered", which separates a bad source from bad
    // egress. `reader` says why the reader did not help (e.g. "throttled").
    return { url, ok: false, status: res.status, reader };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify every URL cited in `text` actually resolves.
 *
 * @returns {Promise<{
 *   ok: boolean,
 *   reason?: string,
 *   checked: Array<{url: string, ok: boolean, status: number|string, via?: "direct"|"reader", reader?: string}>,
 *   // status is the direct leg's answer (number, "timeout" or an error); via
 *   // says which leg reached the page; reader says why the reader did not.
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
    const detail = failed.map((c) => `${c.url} (${c.status}${c.reader ? `; reader ${c.reader}` : ""})`).join(", ");
    return { ok: false, reason: `${failed.length}/${checked.length} citation URL(s) do not resolve: ${detail}`, checked };
  }
  return { ok: true, checked };
}
