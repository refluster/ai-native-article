// Articles the podcast picker keeps stepping past (ML-041, owed (c) follow-up).
//
// pick-article.mjs walks uncovered analysis articles oldest first and steps
// past one whose SourceURLs fail the citation check, handing out the next one
// instead. It stores nothing (ML-041 (b), a per-row counter, is still owed),
// so a stepped-past article stays uncovered and nobody is told: on 2026-12-05
// fourteen articles had been passed over this way for up to 18 days.
//
// This reads the same fact back without any state. The picker is oldest
// first, so an uncovered article OLDER than one that is already in flight
// (script-ready, approved or audio-ready) was passed over when that newer one
// was handed out. The check sees it only while something newer is in flight;
// in the steady state the cadence hands out one article a day, so that is
// most days. "Days waiting" is the age of the article itself, an upper bound
// on how long it has been passed over, not a count of failed fires.
//
// /podcast/publish returns the verdict and raises a `warning` notification
// (one per UTC day) when it is non-empty. The usual cause is a source the
// citation check cannot reach; the operator's fix is a reachable copy of that
// SourceURL in Notion (runbook podcast-pipeline.md §6a).

import { podcastStage, type BacklogPage } from "./backlog.js";

export interface SteppedPastRow { slug: string; daysWaiting: number | null }

export interface PodcastSteppedPast {
  /** Uncovered articles older than the newest article in flight. */
  count: number;
  /** Oldest first, at most `limit`. */
  rows: SteppedPastRow[];
  /** The in-flight article they are older than; null when nothing is in flight. */
  newerInFlightSlug: string | null;
}

const DAY_MS = 86_400_000;

export function podcastSteppedPast(
  pages: BacklogPage[],
  nowMs: number,
  read: { text: (prop: unknown) => string; slug: (page: BacklogPage) => string },
  { limit = 10 }: { limit?: number } = {},
): PodcastSteppedPast {
  let newestInFlight: { at: number; page: BacklogPage } | null = null;
  const uncovered: { at: number; page: BacklogPage }[] = [];
  for (const p of pages) {
    const at = Date.parse(p.created_time ?? "");
    // A row with no readable created_time cannot be placed in the order.
    if (!Number.isFinite(at)) continue;
    const stage = podcastStage(p, read);
    if (stage === "uncovered") uncovered.push({ at, page: p });
    else if (stage === "script-ready" || stage === "approved" || stage === "audio-ready") {
      if (!newestInFlight || at > newestInFlight.at) newestInFlight = { at, page: p };
    }
  }
  if (!newestInFlight) return { count: 0, rows: [], newerInFlightSlug: null };
  const cutoff = newestInFlight.at;
  const passed = uncovered.filter((u) => u.at < cutoff).sort((a, b) => a.at - b.at);
  return {
    count: passed.length,
    rows: passed.slice(0, limit).map((u) => ({
      slug: read.slug(u.page),
      daysWaiting: Math.max(0, Math.floor((nowMs - u.at) / DAY_MS)),
    })),
    newerInFlightSlug: read.slug(newestInFlight.page),
  };
}

const MAX_BODY = 2000;

/** Notification body: who is waiting, for how long, and what to do. Kept
 *  under notify()'s 2000-character limit. */
export function steppedPastMessage(v: PodcastSteppedPast): string {
  const head =
    `${v.count} analysis article(s) older than "${v.newerInFlightSlug}" have no podcast and were passed over by the picker, ` +
    `most often because a SourceURL does not resolve for the citation check. ` +
    `Replace that SourceURL in Notion with a reachable copy (runbook podcast-pipeline.md §6a). Oldest first:`;
  const lines: string[] = [];
  let used = head.length;
  for (const r of v.rows) {
    const line = `\n- ${r.slug} (${r.daysWaiting ?? "?"} day(s) old)`;
    if (used + line.length > MAX_BODY - 40) break;
    lines.push(line);
    used += line.length;
  }
  const more = v.count - lines.length;
  return head + lines.join("") + (more > 0 ? `\n…and ${more} more.` : "");
}
