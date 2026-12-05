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
// Not covered: a fire that declines or fails for a reason other than source
// reachability (script judged too thin, overlap guard) still leaves the article
// at the head. Bounding that needs a per-row attempt counter, i.e. a new Notion
// property, as l1-queue.mjs has for L1 rows.

/**
 * @template T
 * @typedef {{ok: boolean, checked?: Array<{url: string, ok: boolean, status: number|string}>, reason?: string}} ProbeResult
 */

/**
 * Walk `candidates` in the order given and return the first whose sources the
 * probe says resolve, plus every candidate stepped past on the way.
 *
 * @template {{sourceUrls: string}} T
 * @param {T[]} candidates eligible articles, already ordered (oldest first)
 * @param {{probe: (sourceUrls: string) => Promise<ProbeResult<T>>, maxCandidates: number}} opts
 * @returns {Promise<{
 *   picked: T | null,
 *   blocked: Array<{article: T, unreachable: Array<{url: string, status: number|string}>, reason: string}>,
 *   unprobed: number,
 * }>} `unprobed` counts candidates never examined this fire: those behind the
 *   pick, or beyond the walk bound when nothing was picked.
 */
export async function pickFirstReachable(candidates, { probe, maxCandidates }) {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new Error(`maxCandidates must be a positive integer (got ${maxCandidates})`);
  }
  const blocked = [];
  const walk = candidates.slice(0, maxCandidates);
  for (const article of walk) {
    let result;
    try {
      result = await probe(article.sourceUrls);
    } catch (err) {
      // A probe that throws is "could not establish reachability", which the
      // write guard would also refuse. Step past it; never hand out unverified.
      result = { ok: false, reason: `probe error: ${err instanceof Error ? err.message : String(err)}`, checked: [] };
    }
    if (result.ok) {
      return { picked: article, blocked, unprobed: candidates.length - blocked.length - 1 };
    }
    blocked.push({
      article,
      unreachable: (result.checked ?? []).filter((c) => !c.ok).map(({ url, status }) => ({ url, status })),
      reason: result.reason ?? "sources do not resolve",
    });
  }
  return { picked: null, blocked, unprobed: candidates.length - walk.length };
}
