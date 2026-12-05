// Tests for the podcast-script picker's walk rule (ML-041).
//
// `node:test`, reachable via `npm run test:scripts`. The probe is injected, so
// these run with no network: the regression is the rule (which article is
// handed out, what is reported as stepped past), not any URL's reachability.

import { test } from "node:test";
import assert from "node:assert/strict";

import { pickFirstReachable } from "./podcast-queue.mjs";

const article = (slug, sourceUrls = `https://${slug}.example/a`) => ({ slug, sourceUrls });

/** Probe that fails any source list naming one of `walled`. */
const probeWith = (walled) => async (sourceUrls) => {
  const hit = walled.filter((h) => sourceUrls.includes(h));
  return hit.length === 0
    ? { ok: true, checked: [{ url: sourceUrls, ok: true, status: 200 }] }
    : {
        ok: false,
        reason: `${hit.length} citation URL(s) do not resolve`,
        checked: hit.map((h) => ({ url: `https://${h}/x`, ok: false, status: 403 })),
      };
};

test("hands out the oldest article when its sources resolve", async () => {
  const r = await pickFirstReachable([article("a"), article("b")], { probe: probeWith([]), maxCandidates: 8 });
  assert.equal(r.picked.slug, "a");
  assert.deepEqual(r.blocked, []);
  assert.equal(r.unprobed, 1);
});

test("steps past a head article whose source is walled (the ML-041 stall)", async () => {
  const queue = [article("head", "https://ok.example/1, https://walled.example/2"), article("next"), article("later")];
  const r = await pickFirstReachable(queue, { probe: probeWith(["walled.example"]), maxCandidates: 8 });
  assert.equal(r.picked.slug, "next");
  assert.equal(r.blocked.length, 1);
  assert.equal(r.blocked[0].article.slug, "head");
  assert.deepEqual(r.blocked[0].unreachable, [{ url: "https://walled.example/x", status: 403 }]);
  assert.equal(r.unprobed, 1);
});

test("a blocked article is handed out again once its source resolves", async () => {
  const queue = [article("head", "https://walled.example/2"), article("next")];
  const before = await pickFirstReachable(queue, { probe: probeWith(["walled.example"]), maxCandidates: 8 });
  assert.equal(before.picked.slug, "next");
  const after = await pickFirstReachable(queue, { probe: probeWith([]), maxCandidates: 8 });
  assert.equal(after.picked.slug, "head");
});

test("picks nothing, and says how many were never examined, when the walk bound is all blocked", async () => {
  const queue = [article("a", "https://walled.example/1"), article("b", "https://walled.example/2"), article("c")];
  const r = await pickFirstReachable(queue, { probe: probeWith(["walled.example"]), maxCandidates: 2 });
  assert.equal(r.picked, null);
  assert.deepEqual(r.blocked.map((b) => b.article.slug), ["a", "b"]);
  assert.equal(r.unprobed, 1);
});

test("a probe that throws blocks that article instead of handing it out or aborting the walk", async () => {
  const probe = async (sourceUrls) => {
    if (sourceUrls.includes("boom")) throw new Error("socket hang up");
    return { ok: true, checked: [] };
  };
  const r = await pickFirstReachable([article("boom"), article("fine")], { probe, maxCandidates: 8 });
  assert.equal(r.picked.slug, "fine");
  assert.match(r.blocked[0].reason, /probe error: socket hang up/);
});

test("an empty queue picks nothing", async () => {
  const r = await pickFirstReachable([], { probe: probeWith([]), maxCandidates: 8 });
  assert.deepEqual(r, { picked: null, blocked: [], unprobed: 0 });
});

test("rejects a walk bound that would examine nothing", async () => {
  await assert.rejects(() => pickFirstReachable([article("a")], { probe: probeWith([]), maxCandidates: 0 }), /positive integer/);
});
