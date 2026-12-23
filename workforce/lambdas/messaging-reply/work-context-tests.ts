// Unit tests for the pure grounding-packet selection (skill 0.6.0).
import { describe, expect, it } from "vitest";
import {
  questionTerms,
  renderCuratedMemory,
  renderLedgerBlock,
  renderRollingMemory,
  selectNearQuestion,
  selectRecentWork,
  type LedgerRow,
} from "./work-context.js";

const row = (id: string, skill: string, at: string, summary: string, status = "ok"): LedgerRow => ({
  sk: id,
  skill_name: skill,
  status,
  started_at: at,
  summary,
});

describe("selectRecentWork", () => {
  it("orders newest first, caps per skill and drops dispatch breadcrumbs", () => {
    const rows = [
      row("a", "feed-post", "2026-12-01T00:00:00Z", "one"),
      row("b", "feed-post", "2026-12-03T00:00:00Z", "three"),
      row("c", "feed-post", "2026-12-02T00:00:00Z", "two"),
      row("d", "exec-retreat", "2026-11-20T00:00:00Z", "retreat"),
      row("e", "feed-view", "2026-12-04T00:00:00Z", "crumb", "dispatched"),
    ];
    expect(selectRecentWork(rows, 2).map((r) => r.sk)).toEqual(["b", "c", "d"]);
  });
});

describe("questionTerms / selectNearQuestion", () => {
  it("extracts Latin words and CJK bigrams, skipping stopwords and particles", () => {
    const terms = questionTerms("最近やった役員合宿には出たかな？ Did you attend the retreat?");
    expect(terms).toContain("役員");
    expect(terms).toContain("合宿");
    expect(terms).toContain("retreat");
    expect(terms).not.toContain("the");
    expect(terms).not.toContain("には");
  });

  it("ranks by shared terms, then recency, and skips excluded rows", () => {
    const rows = [
      row("a", "feed-post", "2026-06-01T00:00:00Z", "役員合宿の準備メモ"),
      row("b", "feed-post", "2026-09-01T00:00:00Z", "合宿の日程"),
      row("c", "feed-post", "2026-10-01T00:00:00Z", "unrelated"),
      row("d", "feed-post", "2026-11-01T00:00:00Z", "合宿の振り返り"),
    ];
    expect(selectNearQuestion(rows, "役員合宿には出た？").map((r) => r.sk)).toEqual(["a", "d", "b"]);
    expect(selectNearQuestion(rows, "役員合宿には出た？", new Set(["a"])).map((r) => r.sk)).toEqual(["d", "b"]);
    expect(selectNearQuestion(rows, "？")).toEqual([]);
  });
});

describe("budgets are visible, never silent", () => {
  it("ledger block counts what it leaves out", () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(`r${i}`, "s", "2026-12-01T00:00:00Z", "x".repeat(80)));
    const out = renderLedgerBlock(rows, 350);
    expect(out.split("\n").length).toBe(4);
    expect(out).toContain("(7 older entries omitted for prompt budget)");
  });

  it("curated memory is whole under the cap and marked above it", () => {
    expect(renderCuratedMemory("abc")).toBe("abc");
    expect(renderCuratedMemory("a".repeat(50), 10)).toContain("omitted for prompt budget: 40 chars");
  });

  it("rolling memory keeps the newest notes and drops the oldest first", () => {
    const out = renderRollingMemory(["old ".repeat(100), "mid ".repeat(100), "new ".repeat(100)], "SUMMARY", 1100);
    expect(out).toContain("new new");
    expect(out).toContain("mid mid");
    expect(out).not.toContain("old old");
    expect(out).toContain("(1 older run notes omitted for prompt budget)");
    expect(out.indexOf("new new")).toBeLessThan(out.indexOf("mid mid"));
  });
});
