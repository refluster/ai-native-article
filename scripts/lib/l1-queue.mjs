// l1-queue.mjs — which uncovered L1 rows the L1→L2 picker may try this fire,
// and in what order. Pure (no I/O) so the ordering rule is testable; the
// picker (workforce/skills/article-level2/pick-l1-source.mjs) owns the Notion
// reads and writes.
//
// Every row carries one counter, `L2 Attempts`, bumped on two events:
//
//   * a fetch that could not ground an article (source-fetch.mjs said no), and
//   * a hand-out: the picker returned the row to a fire. If that fire
//     publishes, the row becomes covered and leaves the queue, so the bump is
//     moot. If it does not — the cadence judged the body too thin and skipped,
//     or the publish failed — the row is still uncovered at the next fire with
//     a higher count.
//
// The second event is what ML-018 was missing one layer up. A fetch-groundable
// body can still be editorially empty (an X post that is one headline plus
// reply chatter; a wire item inside 40k chars of page chrome). The cadence
// rightly declines it, but that judgement wrote nothing back, so the next fire
// re-picked the identical row — 9 of 10 L2 fires between 2026-10-14 and 10-18
// produced nothing while 11 groundable rows waited behind it.
//
// Ordering is fewest-attempts-first, then oldest-first. A row that was just
// declined or just failed therefore drops behind every untried row instead of
// being retried at the head of the queue, and no single row can stall it: a
// newly registered row (0 attempts) is always tried before any row that has
// already failed, however many failed rows have piled up.
//
// A row that reaches maxAttempts is `exhausted`: the picker ticks its
// `L2 Skip` and tells the operator (2026-12-19, operator decision). There is
// no automatic retry any more — the weekly cooldown retry (2026-10) kept
// 20 dead rows in the queue for 11 days in 2026-12 and nobody was told. To
// retry a row, clear `L2 Skip` and `L2 Attempts` in Notion.

/** @typedef {{attempts: number, created: string}} QueueRow */

/**
 * @template {QueueRow} T
 * @param {T[]} rows uncovered, non-skipped L1 rows
 * @param {{maxAttempts: number}} opts
 * @returns {{eligible: T[], exhausted: T[]}}
 */
export function planQueue(rows, { maxAttempts }) {
  const eligible = [];
  const exhausted = [];
  for (const row of rows) {
    if ((row.attempts ?? 0) < maxAttempts) eligible.push(row);
    else exhausted.push(row);
  }
  eligible.sort(
    (a, b) => (a.attempts ?? 0) - (b.attempts ?? 0) || (a.created ?? "").localeCompare(b.created ?? ""),
  );
  return { eligible, exhausted };
}

/**
 * The operator notice for rows the picker just retired with `L2 Skip`, or
 * null when there are none. Shape matches the engagement `notice` field
 * (POST /agents/{slug}/engagements); the runner copies it verbatim.
 *
 * @param {Array<{id: string, title: string, url: string, reason: string}>} retired
 * @param {number} maxAttempts
 */
export function retiredNotice(retired, maxAttempts) {
  if (retired.length === 0) return null;
  const lines = retired.map((r) => `- ${r.title || "(untitled)"} — ${r.url} — ${r.reason || "?"}`);
  let body =
    `${retired.length} L1 source(s) could not be turned into an L2 explanation after ${maxAttempts} attempts, ` +
    `so the picker ticked "L2 Skip" on them. To retry one, swap in a readable Source URL and clear ` +
    `"L2 Skip" and "L2 Attempts" in Notion.\n` +
    lines.join("\n");
  if (body.length > 2000) body = `${body.slice(0, 1990)}\n…`;
  return {
    severity: "warning",
    title: `L1 source(s) skipped after ${maxAttempts} failed attempts: ${retired.length}`,
    body,
    dedupe_key: `l1-skip:${retired.map((r) => r.id.replace(/-/g, "")).sort().join(",")}`.slice(0, 120),
  };
}
