// The podcast stall verdict (ML-041). Ported from scripts/lib/podcast-stall.test.mjs
// when the rule moved into the Lambda (one copy, #932).

import { describe, expect, it } from "vitest";
import type { PodcastBacklog } from "./backlog.js";
import { daysSince, podcastStallVerdict } from "./stall.js";

const backlog = (over: Partial<PodcastBacklog> = {}): PodcastBacklog => ({
  uncovered: 25, oldestUncoveredDays: 18, oldestUncoveredSlug: "head",
  uncitable: 0, scriptReady: 0, approved: 0, audioReady: 0, ...over,
});
// Last episode 18 days ago: a real stall unless something else clears it.
const opts = { publishedCount: 0, stallDays: 4, daysSinceLastPublish: 18 as number | null };

describe("podcastStallVerdict", () => {
  it("calls an aged queue with nothing in flight and no recent episode stalled (the ML-041 shape)", () => {
    const v = podcastStallVerdict(backlog(), opts);
    expect(v.state).toBe("stalled");
    expect(v.stall_days).toBe(4);
    expect(v.days_since_last_publish).toBe(18);
    expect(v.message).toMatch(/25 analysis article\(s\).*18 day\(s\)/);
    expect(v.message).toMatch(/last episode was published 18 day\(s\) ago/);
    expect(v.message).toMatch(/days-since-last-publish=18d/);
  });

  it("is NOT stalled the run after a healthy publish (published yesterday, nothing in flight, 0 this run)", () => {
    // Production 2026-12-05: 24 uncovered, oldest 25 days, 0 in flight,
    // published 0 this run, but an episode had shipped an hour earlier.
    const v = podcastStallVerdict(
      backlog({ uncovered: 24, oldestUncoveredDays: 25 }),
      { ...opts, daysSinceLastPublish: 1 },
    );
    expect(v.state).toBe("ok");
    expect(v.days_since_last_publish).toBe(1);
    expect(v.message).toMatch(/days-since-last-publish=1d/);
    expect(podcastStallVerdict(backlog(), { ...opts, daysSinceLastPublish: 0 }).state).toBe("ok");
    expect(podcastStallVerdict(backlog(), { ...opts, daysSinceLastPublish: 3 }).state).toBe("ok");
    expect(podcastStallVerdict(backlog(), { ...opts, daysSinceLastPublish: 4 }).state).toBe("stalled");
  });

  it("treats an unknown last publish (null) as not recent, so the check still fails loud", () => {
    const v = podcastStallVerdict(backlog(), { ...opts, daysSinceLastPublish: null });
    expect(v.state).toBe("stalled");
    expect(v.days_since_last_publish).toBeNull();
    expect(v.message).toMatch(/publish date is unknown/);
    expect(v.message).toMatch(/days-since-last-publish=unknown/);
    // ...but null alone never makes a healthy queue red.
    expect(podcastStallVerdict(backlog({ approved: 1 }), { ...opts, daysSinceLastPublish: null }).state).toBe("ok");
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
    expect(() => podcastStallVerdict(backlog(), { ...opts, stallDays: 0 })).toThrow(/positive integer/);
  });
});

describe("daysSince", () => {
  const now = Date.parse("2026-12-05T19:00:00Z");
  it("floors whole days and reads bare dates and RFC 822 dates", () => {
    expect(daysSince("2026-12-05T18:00:00Z", now)).toBe(0);
    expect(daysSince("2026-12-04T18:00:00Z", now)).toBe(1);
    expect(daysSince("2026-11-17", now)).toBe(18);
    expect(daysSince("Wed, 04 Nov 2026 09:00:00 GMT", now)).toBe(31);
  });
  it("returns null for missing or unreadable dates, and 0 for a future date", () => {
    expect(daysSince(null, now)).toBeNull();
    expect(daysSince(undefined, now)).toBeNull();
    expect(daysSince("not a date", now)).toBeNull();
    expect(daysSince("2026-12-06T00:00:00Z", now)).toBe(0);
  });
});
