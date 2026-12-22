// Podcast backlog — how many analysis articles sit at each stage of the
// podcast state machine, and how old the oldest uncovered one is.
//
// /podcast/publish returns this so the daily pipeline can turn red when the
// queue stops moving. Until now the pipeline was green whenever no episode was
// `approved`, which is also what an upstream stall looks like: from 2026-11-17
// the podcast-script cadence produced no script for 18 days and every run
// passed (ML-041, third occurrence).
//
// "Uncovered" follows the picker's eligibility
// (workforce/skills/podcast-script/pick-article.mjs): a live Type=analysis
// article with SourceURLs and no podcastStatus. Keep the two in step.

export type BacklogPage = { id: string; created_time?: string; properties?: Record<string, any> };

export interface PodcastBacklog {
  /** Live analysis articles with sources and no podcast yet. */
  uncovered: number;
  /** Age in whole days of the oldest uncovered article; null when none. */
  oldestUncoveredDays: number | null;
  oldestUncoveredSlug: string | null;
  /** Live analysis articles with no SourceURLs: never eligible for a podcast. */
  uncitable: number;
  /** Scripts waiting for the operator's approval. */
  scriptReady: number;
  approved: number;
  audioReady: number;
}

const LIVE_STATUSES = new Set(["ready", "published"]);
const DAY_MS = 86_400_000;

export type PodcastStage = "uncovered" | "uncitable" | "script-ready" | "approved" | "audio-ready" | "other";

/** Where one row sits in the podcast state machine, as the picker sees it.
 *  The single copy of the eligibility rule on this side (backlog and
 *  stepped-past both read it). */
export function podcastStage(p: BacklogPage, read: { text: (prop: unknown) => string }): PodcastStage {
  const props = p.properties ?? {};
  const pod = read.text(props.podcastStatus).trim().toLowerCase();
  if (pod === "script-ready" || pod === "approved" || pod === "audio-ready") return pod;
  if (pod && pod !== "none") return "other";
  if (read.text(props.Type) !== "analysis") return "other";
  if (!LIVE_STATUSES.has(read.text(props.Status).trim().toLowerCase())) return "other";
  const sources = (read.text(props.SourceURLs) || read.text(props["Source Article URLs"]) || read.text(props["Source URLs"])).trim();
  return sources ? "uncovered" : "uncitable";
}

export function podcastBacklog(
  pages: BacklogPage[],
  nowMs: number,
  read: { text: (prop: unknown) => string; slug: (page: BacklogPage) => string },
): PodcastBacklog {
  const out: PodcastBacklog = {
    uncovered: 0, oldestUncoveredDays: null, oldestUncoveredSlug: null,
    uncitable: 0, scriptReady: 0, approved: 0, audioReady: 0,
  };
  let oldest: { at: number; page: BacklogPage } | null = null;
  for (const p of pages) {
    const stage = podcastStage(p, read);
    if (stage === "script-ready") { out.scriptReady += 1; continue; }
    if (stage === "approved") { out.approved += 1; continue; }
    if (stage === "audio-ready") { out.audioReady += 1; continue; }
    if (stage === "uncitable") { out.uncitable += 1; continue; }
    if (stage !== "uncovered") continue;
    out.uncovered += 1;
    const at = Date.parse(p.created_time ?? "");
    // A row with no readable created_time counts, but cannot be the oldest.
    if (Number.isFinite(at) && (!oldest || at < oldest.at)) oldest = { at, page: p };
  }
  if (oldest) {
    out.oldestUncoveredDays = Math.max(0, Math.floor((nowMs - oldest.at) / DAY_MS));
    out.oldestUncoveredSlug = read.slug(oldest.page);
  }
  return out;
}
