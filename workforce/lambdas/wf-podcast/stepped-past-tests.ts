import { describe, it, expect } from "vitest";
import type { BacklogPage } from "./backlog.js";
import { podcastSteppedPast, steppedPastMessage } from "./stepped-past.js";

const read = { text: (p: unknown) => (typeof p === "string" ? p : ""), slug: (p: BacklogPage) => p.id };
const NOW = Date.parse("2026-12-07T00:00:00Z");
const page = (id: string, created: string, props: Record<string, string> = {}): BacklogPage => ({
  id, created_time: created,
  properties: { Type: "analysis", Status: "ready", SourceURLs: "https://a.example/x", ...props },
});

describe("podcastSteppedPast", () => {
  it("names uncovered articles older than the newest one in flight, oldest first", () => {
    const v = podcastSteppedPast([
      page("walled-b", "2026-11-20T00:00:00Z"),
      page("walled-a", "2026-11-17T00:00:00Z"),
      page("in-flight-old", "2026-11-18T00:00:00Z", { podcastStatus: "approved" }),
      page("in-flight", "2026-11-25T00:00:00Z", { podcastStatus: "script-ready" }),
      page("next-up", "2026-11-30T00:00:00Z"),
      page("done", "2026-12-01T00:00:00Z", { podcastStatus: "published" }),
    ], NOW, read);
    expect(v.count).toBe(2);
    expect(v.newerInFlightSlug).toBe("in-flight");
    expect(v.rows).toEqual([
      { slug: "walled-a", daysWaiting: 20 },
      { slug: "walled-b", daysWaiting: 17 },
    ]);
  });

  it("is empty when nothing is in flight (a published episode is not a reference)", () => {
    const v = podcastSteppedPast([
      page("old", "2026-11-01T00:00:00Z"),
      page("done", "2026-12-01T00:00:00Z", { podcastStatus: "published" }),
    ], NOW, read);
    expect(v).toEqual({ count: 0, rows: [], newerInFlightSlug: null });
  });

  it("is empty in the healthy order: everything uncovered is newer than what is in flight", () => {
    const v = podcastSteppedPast([
      page("in-flight", "2026-11-01T00:00:00Z", { podcastStatus: "audio-ready" }),
      page("next", "2026-11-02T00:00:00Z"),
    ], NOW, read);
    expect(v.count).toBe(0);
  });

  it("ignores rows the picker would never hand out, and rows with no readable created_time", () => {
    const v = podcastSteppedPast([
      page("in-flight", "2026-12-01T00:00:00Z", { podcastStatus: "script-ready" }),
      page("nosrc", "2026-11-01T00:00:00Z", { SourceURLs: "" }),
      page("draft", "2026-11-01T00:00:00Z", { Status: "draft" }),
      page("explain", "2026-11-01T00:00:00Z", { Type: "explanation" }),
      page("undated", ""),
    ], NOW, read);
    expect(v.count).toBe(0);
  });

  it("caps rows at the limit but counts them all", () => {
    const pages = [page("in-flight", "2026-12-01T00:00:00Z", { podcastStatus: "script-ready" })];
    for (let i = 10; i < 30; i++) pages.push(page(`row-${i}`, `2026-11-${i}T00:00:00Z`));
    const v = podcastSteppedPast(pages, NOW, read, { limit: 5 });
    expect(v.count).toBe(20);
    expect(v.rows.map((r) => r.slug)).toEqual(["row-10", "row-11", "row-12", "row-13", "row-14"]);
  });
});

describe("steppedPastMessage", () => {
  it("names the rows, the reference article and the fix", () => {
    const m = steppedPastMessage({ count: 2, newerInFlightSlug: "in-flight", rows: [
      { slug: "walled-a", daysWaiting: 20 }, { slug: "walled-b", daysWaiting: 17 },
    ] });
    expect(m).toMatch(/^2 analysis article\(s\) older than "in-flight"/);
    expect(m).toMatch(/- walled-a \(20 day\(s\) old\)\n- walled-b \(17 day\(s\) old\)$/);
    expect(m).toMatch(/runbook podcast-pipeline\.md §6a/);
  });

  it("stays under notify()'s 2000-character limit and says how many it left out", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ slug: `a-very-long-article-slug-number-${i}-${"x".repeat(40)}`, daysWaiting: i }));
    const m = steppedPastMessage({ count: 250, newerInFlightSlug: "ref", rows });
    expect(m.length).toBeLessThanOrEqual(2000);
    expect(m).toMatch(/…and \d+ more\.$/);
  });
});
