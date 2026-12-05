// podcast-stall.mjs — is the podcast queue stalled? Pure; used by
// workforce/skills/podcast-publish/publish.mjs after the publish call.
//
// The daily pipeline only moves `approved` and `audio-ready` episodes, so it
// passes when there is nothing to move. That is also what an upstream stall
// looks like: analysis articles keep arriving, the podcast-script cadence
// produces no script, and every run stays green. One such stall ran 18 days
// before anyone noticed (ML-041, third occurrence).
//
// Stalled means all of:
//   * at least one uncovered analysis article is `stallDays` old or more;
//   * nothing is in flight (no script-ready, approved or audio-ready row);
//   * this run published nothing.
// A script waiting for the operator's approval counts as in flight: that wait
// is the human gate working, so it is reported as a notice, never as a stall.

/**
 * @param {{uncovered?: number, oldestUncoveredDays?: number|null, oldestUncoveredSlug?: string|null,
 *          uncitable?: number, scriptReady?: number, approved?: number, audioReady?: number} | undefined | null} backlog
 *   from wf-podcast /podcast/publish; absent on a Lambda older than this check
 * @param {{publishedCount: number, stallDays: number}} opts
 * @returns {{state: "unknown"|"ok"|"awaiting-approval"|"stalled", message: string}}
 */
export function podcastStallVerdict(backlog, { publishedCount, stallDays }) {
  if (!Number.isInteger(stallDays) || stallDays < 1) {
    throw new Error(`stallDays must be a positive integer (got ${stallDays})`);
  }
  if (!backlog || typeof backlog !== "object" || !Number.isInteger(backlog.uncovered)) {
    return { state: "unknown", message: "the publish response carries no backlog; stall check not run" };
  }
  const n = (v) => (Number.isInteger(v) ? v : 0);
  const scriptReady = n(backlog.scriptReady);
  const inFlight = scriptReady + n(backlog.approved) + n(backlog.audioReady);
  const age = backlog.oldestUncoveredDays;
  const summary =
    `uncovered=${backlog.uncovered}` +
    (age == null ? "" : ` (oldest ${age}d, ${backlog.oldestUncoveredSlug ?? "?"})`) +
    ` script-ready=${scriptReady} approved=${n(backlog.approved)} audio-ready=${n(backlog.audioReady)}` +
    ` uncitable=${n(backlog.uncitable)} published-this-run=${publishedCount}`;

  const aged = backlog.uncovered > 0 && typeof age === "number" && age >= stallDays;
  if (aged && inFlight === 0 && publishedCount === 0) {
    return {
      state: "stalled",
      message:
        `podcast queue stalled: ${backlog.uncovered} analysis article(s) have no podcast, the oldest for ${age} day(s), ` +
        `and no script is in flight. The podcast-script cadence is producing nothing: read its latest runs ` +
        `(a source the citation guard cannot reach, or the cadence not firing). ${summary}`,
    };
  }
  if (scriptReady > 0) {
    return { state: "awaiting-approval", message: `${scriptReady} script(s) wait for approval in Notion (script-ready → approved). ${summary}` };
  }
  return { state: "ok", message: summary };
}
