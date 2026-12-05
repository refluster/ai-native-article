// The podcast stall verdict (ML-041). Ported from scripts/lib/podcast-stall.test.mjs
// when the rule moved into the Lambda (one copy, #932).

import { describe, expect, it } from "vitest";
import type { PodcastBacklog } from "./backlog.js";
import { podcastStallVerdict } from "./stall.js";

const backlog = (over: Partial<PodcastBacklog> = {}): PodcastBacklog => ({
  uncovered: 25, oldestUncoveredDays: 18, oldestUncoveredSlug: "head",
  uncitable: 0, scriptReady: 0, approved: 0, audioReady: 0, ...over,
});
const opts = { publishedCount: 0, stallDays: 4 };

describe("podcastStallVerdict", () => {
  it("calls an aged queue with nothing in flight stalled (the ML-041 shape)", () => {
    const v = podcastStallVerdict(backlog(), opts);
    expect(v.state).toBe("stalled");
    expect(v.stall_days).toBe(4);
    expect(v.message).toMatch(/25 analysis article\(s\).*18 day\(s\)/);
  });

  it("treats a script waiting for approval as in flight, not a stall", () => {
    const v = podcastStallVerdict(backlog({ scriptReady: 3 }), opts);
    expect(v.state).toBe("awaiting-approval");
    expect(v.message).toMatch(/3 script\(s\) wait for approval/);
  });

  it("clears the stall on approved or audio-ready episodes, or a publish this run", () => {
    expect(podcastStallVerdict(backlog({ approved: 1 }), opts).state).toBe("ok");
    expect(podcastStallVerdict(backlog({ audioReady: 1 }), opts).state).toBe("ok");
    expect(podcastStallVerdict(backlog(), { ...opts, publishedCount: 2 }).state).toBe("ok");
  });

  it("does not call a young or empty queue stalled", () => {
    expect(podcastStallVerdict(backlog({ oldestUncoveredDays: 3 }), opts).state).toBe("ok");
    expect(podcastStallVerdict(backlog({ oldestUncoveredDays: 4 }), opts).state).toBe("stalled");
    expect(
      podcastStallVerdict(backlog({ uncovered: 0, oldestUncoveredDays: null, oldestUncoveredSlug: null }), opts).state,
    ).toBe("ok");
  });

  it("rejects a threshold that is not a positive integer", () => {
    expect(() => podcastStallVerdict(backlog(), { publishedCount: 0, stallDays: 0 })).toThrow(/positive integer/);
  });
});
