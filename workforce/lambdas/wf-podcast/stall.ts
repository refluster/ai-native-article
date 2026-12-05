// Is the podcast queue stalled? The ONE copy of the stall rule (ML-041, #932).
//
// /podcast/publish computes the verdict here and returns it as `stall`;
// workforce/skills/podcast-publish/publish.mjs only reads it (exit 4 on
// `stalled`), and the route raises an operator notification from the same
// verdict. Moved here from scripts/lib/podcast-stall.mjs so the CI exit code
// and the notification can never disagree.
//
// The daily pipeline only moves `approved` and `audio-ready` episodes, so it
// passes when there is nothing to move. That is also what an upstream stall
// looks like: analysis articles keep arriving, the podcast-script cadence
// produces no script, and every run stays green. One such stall ran 18 days
// before anyone noticed.
//
// Stalled means all of:
//   * at least one uncovered analysis article is `stallDays` old or more;
//   * nothing is in flight (no script-ready, approved or audio-ready row);
//   * this run published nothing.
// A script waiting for the operator's approval counts as in flight: that wait
// is the human gate working, so it is reported as `awaiting-approval`, never
// as a stall.

import type { PodcastBacklog } from "./backlog.js";

export type PodcastStallState = "ok" | "awaiting-approval" | "stalled";

export interface PodcastStallVerdict {
  state: PodcastStallState;
  message: string;
  /** The threshold the verdict was computed with. */
  stall_days: number;
}

export function podcastStallVerdict(
  backlog: PodcastBacklog,
  opts: { publishedCount: number; stallDays: number },
): PodcastStallVerdict {
  const { publishedCount, stallDays } = opts;
  if (!Number.isInteger(stallDays) || stallDays < 1) {
    throw new Error(`stallDays must be a positive integer (got ${stallDays})`);
  }
  const inFlight = backlog.scriptReady + backlog.approved + backlog.audioReady;
  const age = backlog.oldestUncoveredDays;
  const summary =
    `uncovered=${backlog.uncovered}` +
    (age == null ? "" : ` (oldest ${age}d, ${backlog.oldestUncoveredSlug ?? "?"})`) +
    ` script-ready=${backlog.scriptReady} approved=${backlog.approved} audio-ready=${backlog.audioReady}` +
    ` uncitable=${backlog.uncitable} published-this-run=${publishedCount}`;

  const aged = backlog.uncovered > 0 && age != null && age >= stallDays;
  if (aged && inFlight === 0 && publishedCount === 0) {
    return {
      state: "stalled",
      stall_days: stallDays,
      message:
        `podcast queue stalled: ${backlog.uncovered} analysis article(s) have no podcast, the oldest for ${age} day(s), ` +
        `and no script is in flight. The podcast-script cadence is producing nothing: read its latest runs ` +
        `(a source the citation guard cannot reach, or the cadence not firing). ${summary}`,
    };
  }
  if (backlog.scriptReady > 0) {
    return {
      state: "awaiting-approval",
      stall_days: stallDays,
      message: `${backlog.scriptReady} script(s) wait for approval in Notion (script-ready → approved). ${summary}`,
    };
  }
  return { state: "ok", stall_days: stallDays, message: summary };
}
