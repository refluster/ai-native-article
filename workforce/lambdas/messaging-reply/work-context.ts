// Pure selection + rendering for the messaging-reply grounding packet
// (skill 0.6.0). No AWS imports — the handler does the reads, this module
// decides what goes into the prompt and in which order, so the budget logic
// is unit-testable on its own.
//
// Three rules, all from one observed failure (an executive could not say
// whether they had attended last week's retreat although the engagement row
// and the curated memory both recorded it):
//
//   1. Newest first. Anything trimmed for budget is the OLDEST material,
//      and the trim is always visible in the prompt (never a silent cut).
//   2. Near the question. Ledger rows that share words with the inbound
//      message are surfaced even when they are not among the newest and
//      carry no embedding (operator-recorded engagements usually do not).
//   3. Enough of it. The old packet was 1,200 chars of the rolling summary
//      plus three recalled rows; the ceilings below add up to roughly a
//      hundred times that.

/** The slice of an EXEC row this module needs (structurally compatible with
 *  shared/project.ts ExecutionRow). */
export interface LedgerRow {
  sk: string;
  skill_name: string;
  status: string;
  started_at: string;
  summary?: string;
  error?: string;
  artifact_ref?: { summary?: string };
}

/** Curated MEMORY.md (ADR-0019). The write contract already bounds it to
 *  16 KiB, so it is normally included whole. */
export const CURATED_MEMORY_CHARS = 16 * 1024;
/** Rolling memory: run notes since the last compaction + the summary. */
export const ROLLING_MEMORY_CHARS = 80_000;
/** Newest-first ledger lines. */
export const RECENT_WORK_CHARS = 12_000;
export const RECENT_WORK_MAX_LINES = 60;
/** High-frequency cadences (feed-post, feed-view, daily-research) would
 *  otherwise fill the whole window; cap each skill so a single engagement
 *  row from last week still makes the list. */
export const RECENT_WORK_PER_SKILL = 5;
/** Ledger lines that share words with the inbound message. */
export const NEAR_QUESTION_CHARS = 6_000;
export const NEAR_QUESTION_MAX_LINES = 15;
/** Semantic recall block (overrides the runner's 1,500 default). */
export const RECALL_CHARS = 6_000;
export const RECALL_K = 10;

const OMIT = (n: number, what: string) => `- (${n} older ${what} omitted for prompt budget)`;

function rowSummary(row: LedgerRow): string {
  return (row.summary ?? row.artifact_ref?.summary ?? row.error ?? "(no summary)").replace(/\s+/g, " ").trim();
}

export function renderLedgerLine(row: LedgerRow): string {
  return `- [${row.started_at.slice(0, 10)} · ${row.skill_name} · ${row.status}] ${rowSummary(row)}`;
}

function newestFirst<T extends { started_at: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0));
}

/** Newest-first rows, at most `perSkill` of any one skill. */
export function selectRecentWork(
  rows: readonly LedgerRow[],
  perSkill = RECENT_WORK_PER_SKILL,
  maxLines = RECENT_WORK_MAX_LINES,
): LedgerRow[] {
  const seen = new Map<string, number>();
  const out: LedgerRow[] = [];
  for (const row of newestFirst(rows)) {
    if (row.status === "dispatched") continue; // breadcrumbs, not runs
    const n = seen.get(row.skill_name) ?? 0;
    if (n >= perSkill) continue;
    seen.set(row.skill_name, n + 1);
    out.push(row);
    if (out.length >= maxLines) break;
  }
  return out;
}

const STOPWORDS = new Set([
  "the", "and", "for", "you", "your", "are", "was", "were", "did", "does", "have", "has", "had", "with", "that",
  "this", "what", "when", "where", "which", "who", "how", "why", "about", "from", "into", "our", "any", "can",
  "could", "would", "should", "there", "their", "them", "then", "than", "been", "not", "but", "out", "get", "got",
]);

/** Terms of a message for lexical matching: lower-cased Latin words of three
 *  or more letters (minus stopwords) and bigrams of CJK runs, so a Japanese
 *  question matches Japanese summaries without a tokenizer. */
export function questionTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const w of text.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []) {
    if (!STOPWORDS.has(w)) terms.add(w);
  }
  for (const run of text.match(/[\u3040-\u30ff\u3400-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const bi = run.slice(i, i + 2);
      // Skip pure-hiragana bigrams: they are mostly particles and inflection.
      if (!/^[\u3040-\u309f]{2}$/.test(bi)) terms.add(bi);
    }
  }
  return [...terms];
}

/** Rows that share at least one term with the question, best match first,
 *  ties broken newest-first. Rows in `exclude` (already shown) are skipped. */
export function selectNearQuestion(
  rows: readonly LedgerRow[],
  question: string,
  exclude: ReadonlySet<string> = new Set(),
  maxLines = NEAR_QUESTION_MAX_LINES,
): LedgerRow[] {
  const terms = questionTerms(question);
  if (terms.length === 0) return [];
  const scored: Array<{ row: LedgerRow; score: number }> = [];
  for (const row of rows) {
    if (row.status === "dispatched" || exclude.has(row.sk)) continue;
    const hay = `${row.skill_name} ${rowSummary(row)}`.toLowerCase();
    let score = 0;
    for (const t of terms) if (hay.includes(t)) score++;
    if (score > 0) scored.push({ row, score });
  }
  scored.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.row.started_at < b.row.started_at ? 1 : -1,
  );
  return scored.slice(0, maxLines).map((s) => s.row);
}

/** Render rows as lines under a char budget. Input order is priority order;
 *  what does not fit is counted in a visible marker. */
export function renderLedgerBlock(rows: readonly LedgerRow[], charCap: number, what = "entries"): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < rows.length; i++) {
    let line = renderLedgerLine(rows[i]!);
    if (line.length > 1200) line = `${line.slice(0, 1200)}…`;
    if (used + line.length + 1 > charCap) {
      lines.push(OMIT(rows.length - i, what));
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

/** Curated memory: whole when it fits; otherwise the head (the document is
 *  topical, not chronological) with a visible marker. */
export function renderCuratedMemory(body: string, charCap = CURATED_MEMORY_CHARS): string {
  const text = body.trim();
  if (text.length <= charCap) return text;
  return `${text.slice(0, charCap)}\n…(rest of memory omitted for prompt budget: ${text.length - charCap} chars)`;
}

/** Rolling memory, newest first: run notes written since the last compaction
 *  (newest → oldest), then the compacted summary. Whole notes are dropped
 *  from the old end when the budget is exceeded; the summary is truncated
 *  last, at its tail. */
export function renderRollingMemory(
  runNotesOldestFirst: readonly string[],
  summary: string | undefined,
  charCap = ROLLING_MEMORY_CHARS,
): string {
  const parts: string[] = [];
  let used = 0;
  const notes = [...runNotesOldestFirst].reverse().map((n) => n.trim()).filter((n) => n.length > 0);
  let dropped = 0;
  for (let i = 0; i < notes.length; i++) {
    const block = `### Run note (${i === 0 ? "most recent" : `${i + 1} runs back`})\n\n${notes[i]!}`;
    if (used + block.length > charCap) {
      dropped = notes.length - i;
      break;
    }
    parts.push(block);
    used += block.length + 2;
  }
  if (dropped > 0) parts.push(OMIT(dropped, "run notes"));
  const sum = summary?.trim();
  if (sum) {
    const room = Math.max(0, charCap - used);
    if (room > 200) {
      const body = sum.length > room ? `${sum.slice(0, room)}\n…(older memory omitted)` : sum;
      parts.push(`### Long-term summary\n\n${body}`);
    } else {
      parts.push("- (long-term summary omitted for prompt budget)");
    }
  }
  return parts.join("\n\n");
}
