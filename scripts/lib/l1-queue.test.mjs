// Tests for the L1→L2 queue plan. Run with `npm run test:scripts`.

import { test } from "node:test";
import assert from "node:assert/strict";

import { planQueue, retiredNotice } from "./l1-queue.mjs";

const opts = { maxAttempts: 3 };
const row = (id, attempts, created) => ({ id, attempts, created });
const ids = (rows) => rows.map((r) => r.id);

test("a declined head row drops behind untried rows instead of stalling the queue", () => {
  // The 2026-10 stall: the oldest row was handed out, skipped, and re-picked forever.
  const { eligible } = planQueue(
    [row("tweet", 1, "2026-10-09"), row("layerx", 0, "2026-10-09T01"), row("cnbc", 0, "2026-10-13")],
    opts,
  );
  assert.deepEqual(ids(eligible), ["layerx", "cnbc", "tweet"]);
});

test("ties on attempts keep oldest-first", () => {
  const { eligible } = planQueue([row("b", 0, "2026-10-02"), row("a", 0, "2026-10-01")], opts);
  assert.deepEqual(ids(eligible), ["a", "b"]);
});

test("a row at maxAttempts is exhausted, not retried", () => {
  const { eligible, exhausted } = planQueue([row("dead", 3, "2026-08-01"), row("older-dead", 7, "2026-07-01"), row("live", 2, "2026-09-01")], opts);
  assert.deepEqual(ids(eligible), ["live"]);
  assert.deepEqual(ids(exhausted), ["dead", "older-dead"]);
});

test("a fresh row goes first however many failed rows have piled up", () => {
  const piled = Array.from({ length: 50 }, (_, i) => row(`failed-${i}`, 2, `2026-11-${String(i % 28 + 1).padStart(2, "0")}`));
  const { eligible } = planQueue([...piled, row("fresh", 0, "2026-12-18")], opts);
  assert.equal(eligible[0].id, "fresh");
});

test("no notice when nothing was retired", () => {
  assert.equal(retiredNotice([], 3), null);
});

test("the notice names every retired row, stays under the limits, and keys on the row ids", () => {
  const retired = [
    { id: "aaaa-1", title: "Reuters piece", url: "https://reuters.com/x", reason: "direct HTTP 401; reader HTTP 403" },
    { id: "bbbb-2", title: "", url: "https://x.com/y", reason: "thin body" },
  ];
  const n = retiredNotice(retired, 3);
  assert.equal(n.severity, "warning");
  assert.match(n.title, /3 failed attempts: 2$/);
  assert.match(n.body, /Reuters piece — https:\/\/reuters\.com\/x — direct HTTP 401/);
  assert.match(n.body, /\(untitled\) — https:\/\/x\.com\/y/);
  assert.equal(n.dedupe_key, "l1-skip:aaaa1,bbbb2");
  const many = Array.from({ length: 80 }, (_, i) => ({ id: `id-${i}`, title: "t".repeat(40), url: `https://e.org/${i}`, reason: "r".repeat(40) }));
  const big = retiredNotice(many, 3);
  assert.ok(big.body.length <= 2000);
  assert.ok(big.dedupe_key.length <= 120);
});
