// podcast-queue.mjs — which uncovered analysis article the podcast-script
// picker hands out this fire. Pure (no I/O): the picker
// (workforce/skills/podcast-script/pick-article.mjs) owns the Notion read and
// supplies the reachability probe, so the walk rule is testable offline.
//
// Why a walk and not "oldest first": podcast-script/publish-notion.mjs refuses
// a script whose cited URLs do not resolve (mandatory-citation guard, ADR-0016
// + issue #673). An article whose sources the runner cannot reach therefore
// fails at write time on every fire, stays `podcastStatus=none`, and — being
// the oldest — is handed out again next fire. From 2026-11-17 one article with
// a bot-walled source held the head of the queue for 18 consecutive daily
// fires while 24 newer articles waited behind it (ML-041, third occurrence of the ML-018
// head-of-line class).
//
// So the picker asks the same question the write guard will ask, before any
// script is drafted, and steps past an article that cannot pass it. Nothing is
// persisted: an article blocked this fire is probed again next fire, and is
// handed out (oldest first) as soon as its sources resolve. That makes the
// block self-expiring, which ML-041's corollary requires — a block decided
// from a transient signal must not be permanent.
//
// Not covered — each of these still leaves the article at the head, and only a
// per-row attempt counter (a new Notion property, as l1-queue.mjs has for L1
// rows) bounds them:
//   * a fire that declines or fails for another reason (script judged too thin,
//     overlap guard);
//   * a script citing a URL the article body credits that is not in SourceURLs
//     — the write guard checks the citations file, the picker only SourceURLs;
//   * a source that answers the probe and then refuses the write minutes later
//     (bot walls are intermittent).

/**
 * @typedef {{url: string, ok: boolean, status: number|string}} UrlCheck
 * @typedef {{ok: boolean, checked?: UrlCheck[], reason?: string}} ProbeResult
 */

/** URLs in a SourceURLs cell. The cadences join with ", ", but a hand-edited
 *  cell may use a bare comma or `、`, which a URL regex alone would fuse into
 *  one unreachable URL — and that row would then be stepped past forever. */
export function splitSourceUrls(sourceUrls, extractUrls) {
  return [...new Set(String(sourceUrls ?? "").split(/[\s,、]+/).flatMap((part) => extractUrls(part)))];
}

/**
 * Build the probe the walk uses: "do all of this article's SourceURLs resolve?"
 * Each distinct URL is checked once per probe instance (the same source recurs
 * across queued articles — one walled URL was cited by five of them).
 *
 * @param {{
 *   checkUrl: (url: string) => Promise<UrlCheck>,
 *   extractUrls: (text: string) => string[],
 * }} deps `checkUrl` is the write guard's own check, applied to one URL.
 * @returns {(sourceUrls: string) => Promise<ProbeResult>}
 */
export function createSourceProbe({ checkUrl, extractUrls }) {
  const cache = new Map();
  const once = (url) => {
    if (!cache.has(url)) {
      cache.set(
        url,
        Promise.resolve()
          .then(() => checkUrl(url))
          .catch((err) => ({ url, ok: false, status: `error: ${err instanceof Error ? err.message : String(err)}` })),
      );
    }
    return cache.get(url);
  };
  return async (sourceUrls) => {
    const urls = splitSourceUrls(sourceUrls, extractUrls);
    if (urls.length === 0) return { ok: false, reason: "SourceURLs holds no http(s) URL", checked: [] };
    const checked = await Promise.all(urls.map(once));
    const failed = checked.filter((c) => !c.ok);
    return failed.length === 0
      ? { ok: true, checked }
      : { ok: false, reason: `${failed.length}/${checked.length} source URL(s) do not resolve`, checked };
  };
}

/**
 * Walk `candidates` in the order given and return the first whose sources the
 * probe says resolve, plus every candidate stepped past on the way.
 *
 * The walk stops early at `maxCandidates` or when `budgetMs` has elapsed, so a
 * run of hanging sources cannot outlast the caller's own timeout and leave no
 * output at all. Whatever was not examined is counted in `unprobed`.
 *
 * @template {{sourceUrls: string}} T
 * @param {T[]} candidates eligible articles, already ordered (oldest first)
 * @param {{
 *   probe: (sourceUrls: string) => Promise<ProbeResult>,
 *   maxCandidates: number,
 *   budgetMs?: number,
 *   now?: () => number,
 * }} opts
 * @returns {Promise<{
 *   picked: T | null,
 *   blocked: Array<{article: T, unreachable: Array<{url: string, status: number|string}>, reason: string}>,
 *   unprobed: number,
 *   stoppedBy: "picked" | "exhausted" | "max-candidates" | "budget",
 * }>} `unprobed` counts candidates never examined this fire. When nothing was
 *   picked and `unprobed > 0`, the answer is incomplete, not an empty queue.
 */
export async function pickFirstReachable(candidates, { probe, maxCandidates, budgetMs = Infinity, now = Date.now }) {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new Error(`maxCandidates must be a positive integer (got ${maxCandidates})`);
  }
  const blocked = [];
  const startedAt = now();
  let examined = 0;
  for (const article of candidates) {
    if (examined >= maxCandidates) {
      return { picked: null, blocked, unprobed: candidates.length - examined, stoppedBy: "max-candidates" };
    }
    if (now() - startedAt >= budgetMs) {
      return { picked: null, blocked, unprobed: candidates.length - examined, stoppedBy: "budget" };
    }
    examined += 1;
    let result;
    try {
      result = await probe(article.sourceUrls);
    } catch (err) {
      // A probe that throws is "could not establish reachability", which the
      // write guard would also refuse. Step past it; never hand out unverified.
      result = { ok: false, reason: `probe error: ${err instanceof Error ? err.message : String(err)}`, checked: [] };
    }
    if (result.ok) {
      return { picked: article, blocked, unprobed: candidates.length - examined, stoppedBy: "picked" };
    }
    blocked.push({
      article,
      unreachable: (result.checked ?? []).filter((c) => !c.ok).map(({ url, status }) => ({ url, status })),
      reason: result.reason ?? "sources do not resolve",
    });
  }
  return { picked: null, blocked, unprobed: 0, stoppedBy: "exhausted" };
}

/**
 * True when not one stepped-past source got an HTTP answer: every failure was a
 * timeout, a connection error or a proxy refusal. A publisher's bot wall answers
 * (403); a dead egress does not. With nothing picked, that pattern is the
 * runner's network failing, not a queue of walled articles, and the caller must
 * not report it as a quiet day.
 */
export function looksLikeEgressFailure(blocked) {
  const statuses = blocked.flatMap((b) => b.unreachable.map((u) => u.status));
  return statuses.length > 0 && statuses.every((s) => typeof s !== "number");
}
