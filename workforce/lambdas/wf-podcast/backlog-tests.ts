import { describe, it, expect } from "vitest";
import { podcastBacklog, type BacklogPage } from "./backlog.js";

const read = { text: (p: unknown) => (typeof p === "string" ? p : ""), slug: (p: BacklogPage) => p.id };
const NOW = Date.parse("2026-12-05T00:00:00Z");
const page = (id: string, created: string, props: Record<string, string>): BacklogPage => ({
  id, created_time: created,
  properties: { Type: "analysis", Status: "ready", SourceURLs: "https://a.example/x", ...props },
});

describe("podcastBacklog", () => {
  it("counts each stage and dates the oldest uncovered article", () => {
    const b = podcastBacklog([
      page("old", "2026-11-17T00:00:00Z", {}),
      page("new", "2026-12-04T12:00:00Z", { podcastStatus: "none" }),
      page("s", "2026-11-01T00:00:00Z", { podcastStatus: "script-ready" }),
      page("a", "2026-11-01T00:00:00Z", { podcastStatus: "Approved" }),
      page("r", "2026-11-01T00:00:00Z", { podcastStatus: "audio-ready" }),
      page("p", "2026-10-01T00:00:00Z", { podcastStatus: "published" }),
    ], NOW, read);
    expect(b).toEqual({
      uncovered: 2, oldestUncoveredDays: 18, oldestUncoveredSlug: "old",
      uncitable: 0, scriptReady: 1, approved: 1, audioReady: 1,
    });
  });

  it("leaves out rows the picker would never hand out", () => {
    const b = podcastBacklog([
      page("explain", "2026-11-01T00:00:00Z", { Type: "explanation" }),
      page("draft", "2026-11-01T00:00:00Z", { Status: "draft" }),
      page("nosrc", "2026-11-01T00:00:00Z", { SourceURLs: " " }),
      page("alt", "2026-12-03T00:00:00Z", { SourceURLs: "", "Source URLs": "https://b.example/y" }),
    ], NOW, read);
    expect(b.uncovered).toBe(1);
    expect(b.oldestUncoveredSlug).toBe("alt");
    expect(b.oldestUncoveredDays).toBe(2);
    expect(b.uncitable).toBe(1);
  });

  it("reports no age for an empty queue", () => {
    const b = podcastBacklog([page("p", "2026-10-01T00:00:00Z", { podcastStatus: "published" })], NOW, read);
    expect(b.uncovered).toBe(0);
    expect(b.oldestUncoveredDays).toBeNull();
    expect(b.oldestUncoveredSlug).toBeNull();
  });

  it("counts a row with an unreadable created_time without letting it be the oldest", () => {
    const b = podcastBacklog([{ ...page("x", "", {}) }, page("y", "2026-12-01T00:00:00Z", {})], NOW, read);
    expect(b.uncovered).toBe(2);
    expect(b.oldestUncoveredSlug).toBe("y");
  });
});
