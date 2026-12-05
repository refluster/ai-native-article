// Tests for the podcast pipeline's stall verdict (ML-041). `npm run test:scripts`.

import { test } from "node:test";
import assert from "node:assert/strict";

import { podcastStallVerdict } from "./podcast-stall.mjs";

const backlog = (over = {}) => ({
  uncovered: 25, oldestUncoveredDays: 18, oldestUncoveredSlug: "head",
  uncitable: 0, scriptReady: 0, approved: 0, audioReady: 0, ...over,
});
const opts = { publishedCount: 0, stallDays: 4 };

test("an aged queue with nothing in flight is stalled (the ML-041 shape)", () => {
  const v = podcastStallVerdict(backlog(), opts);
  assert.equal(v.state, "stalled");
  assert.match(v.message, /25 analysis article\(s\).*18 day\(s\)/);
});

test("a script waiting for approval is in flight, not a stall", () => {
  const v = podcastStallVerdict(backlog({ scriptReady: 3 }), opts);
  assert.equal(v.state, "awaiting-approval");
  assert.match(v.message, /3 script\(s\) wait for approval/);
});

test("approved or audio-ready episodes, or a publish this run, clear the stall", () => {
  assert.equal(podcastStallVerdict(backlog({ approved: 1 }), opts).state, "ok");
  assert.equal(podcastStallVerdict(backlog({ audioReady: 1 }), opts).state, "ok");
  assert.equal(podcastStallVerdict(backlog(), { ...opts, publishedCount: 2 }).state, "ok");
});

test("a young or empty queue is not stalled", () => {
  assert.equal(podcastStallVerdict(backlog({ oldestUncoveredDays: 3 }), opts).state, "ok");
  assert.equal(podcastStallVerdict(backlog({ oldestUncoveredDays: 4 }), opts).state, "stalled");
  assert.equal(podcastStallVerdict(backlog({ uncovered: 0, oldestUncoveredDays: null, oldestUncoveredSlug: null }), opts).state, "ok");
});

test("a response with no backlog is unknown, never ok", () => {
  assert.equal(podcastStallVerdict(undefined, opts).state, "unknown");
  assert.equal(podcastStallVerdict({ uncovered: "25" }, opts).state, "unknown");
});

test("rejects a threshold that is not a positive integer", () => {
  assert.throws(() => podcastStallVerdict(backlog(), { publishedCount: 0, stallDays: 0 }), /positive integer/);
});
