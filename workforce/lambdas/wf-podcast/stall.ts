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
//   * this run published nothing;
//   * no episode was published in the last `stallDays` days either.
// The last condition is a time signal, not a snapshot. In the healthy steady
// state an episode ships, and the NEXT run (the daily cron or a manual
// re-run) finds nothing in flight and publishes nothing; without the time
// signal that run read "stalled" although an episode went out hours earlier
// (seen in production on 2026-12-05). The last publish time is the newest
// pubDate in the RSS feed the route has just rebuilt: an episode's pubDate is
// fixed when it first enters the feed. `daysSinceLastPublish` null means
// unknown (no episode in the feed, or no readable date) and counts as NOT
// recent, so an unknown last publish never silences the check: it fails loud.
//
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
  /** Whole days since the newest episode in the feed was published; null = unknown or none. */
  days_since_last_publish: number | null;
}

const DAY_MS = 86_400_000;

/** Whole days from `iso` to `nowMs`; null when `iso` is missing or unreadable. */
export function daysSince(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / DAY_MS));
}

export function podcastStallVerdict(
  backlog: PodcastBacklog,
  opts: { publishedCount: number; stallDays: number; daysSinceLastPublish: number | null },
): PodcastStallVerdict {
  const { publishedCount, stallDays, daysSinceLastPublish } = opts;
  if (!Number.isInteger(stallDays) || stallDays < 1) {
    throw new Error(`stallDays must be a positive integer (got ${stallDays})`);
  }
  const inFlight = backlog.scriptReady + backlog.approved + backlog.audioReady;
  const age = backlog.oldestUncoveredDays;
  const lastPublish = daysSinceLastPublish == null ? "unknown" : `${daysSinceLastPublish}d`;
  const summary =
    `uncovered=${backlog.uncovered}` +
    (age == null ? "" : ` (oldest ${age}d, ${backlog.oldestUncoveredSlug ?? "?"})`) +
    ` script-ready=${backlog.scriptReady} approved=${backlog.approved} audio-ready=${backlog.audioReady}` +
    ` uncitable=${backlog.uncitable} published-this-run=${publishedCount}` +
    ` days-since-last-publish=${lastPublish}`;
  const base = { stall_days: stallDays, days_since_last_publish: daysSinceLastPublish };

  const aged = backlog.uncovered > 0 && age != null && age >= stallDays;
  // Unknown (null) is deliberately "not recent": see the header.
  const publishedRecently = daysSinceLastPublish != null && daysSinceLastPublish < stallDays;
  if (aged && inFlight === 0 && publishedCount === 0 && !publishedRecently) {
    const last =
      daysSinceLastPublish == null
        ? "the last episode's publish date is unknown (no dated episode in the feed)"
        : `the last episode was published ${daysSinceLastPublish} day(s) ago`;
    return {
      ...base,
      state: "stalled",
      message:
        `podcast queue stalled: ${backlog.uncovered} analysis article(s) have no podcast, the oldest for ${age} day(s), ` +
        `no script is in flight, and ${last}. The podcast-script cadence is producing nothing: read its latest runs ` +
        `(a source the citation guard cannot reach, or the cadence not firing). ${summary}`,
    };
  }
  if (backlog.scriptReady > 0) {
    return {
      ...base,
      state: "awaiting-approval",
      message: `${backlog.scriptReady} script(s) wait for approval in Notion (script-ready → approved). ${summary}`,
    };
  }
  return { ...base, state: "ok", message: summary };
}
