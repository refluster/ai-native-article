// Tests for the podcast-script picker's walk rule (ML-041).
//
// `node:test`, reachable via `npm run test:scripts`. The probe is injected, so
// these run with no network: the regression is the rule (which article is
// handed out, what is reported as stepped past), not any URL's reachability.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createSourceProbe, looksLikeEgressFailure, pickFirstReachable, splitSourceUrls } from "./podcast-queue.mjs";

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
  assert.equal(r.stoppedBy, "max-candidates");
});

test("stops at the time budget and reports the rest as not examined", async () => {
  let t = 0;
  const probe = async () => {
    t += 60;
    return { ok: false, reason: "walled", checked: [{ url: "https://w/x", ok: false, status: 403 }] };
  };
  const r = await pickFirstReachable([article("a"), article("b"), article("c"), article("d")], { probe, maxCandidates: 40, budgetMs: 100, now: () => t });
  assert.equal(r.picked, null);
  assert.deepEqual(r.blocked.map((b) => b.article.slug), ["a", "b"]);
  assert.equal(r.unprobed, 2);
  assert.equal(r.stoppedBy, "budget");
});

test("a fully walled queue is a complete answer", async () => {
  const r = await pickFirstReachable([article("a", "https://walled.example/1")], { probe: probeWith(["walled.example"]), maxCandidates: 8 });
  assert.equal(r.unprobed, 0);
  assert.equal(r.stoppedBy, "exhausted");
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
  assert.deepEqual(r, { picked: null, blocked: [], unprobed: 0, stoppedBy: "exhausted" });
});

test("rejects a walk bound that would examine nothing", async () => {
  await assert.rejects(() => pickFirstReachable([article("a")], { probe: probeWith([]), maxCandidates: 0 }), /positive integer/);
});

// ── the probe the picker wires in ──────────────────────────────────────────

const extractUrls = (text) => text.match(/https?:\/\/[^\s<>"']+/g) ?? [];

test("splitSourceUrls separates on comma, 、 and whitespace, and de-duplicates", () => {
  assert.deepEqual(
    splitSourceUrls("https://a.example/x,https://b.example/y、https://c.example/z https://a.example/x", extractUrls),
    ["https://a.example/x", "https://b.example/y", "https://c.example/z"],
  );
  assert.deepEqual(splitSourceUrls("", extractUrls), []);
});

test("the probe checks each distinct URL once across articles", async () => {
  const calls = [];
  const probe = createSourceProbe({
    extractUrls,
    checkUrl: async (url) => {
      calls.push(url);
      return { url, ok: !url.includes("walled"), status: url.includes("walled") ? 403 : 200 };
    },
  });
  const first = await probe("https://ok.example/1, https://walled.example/2");
  const second = await probe("https://walled.example/2, https://ok.example/3");
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.deepEqual(first.checked.filter((c) => !c.ok), [{ url: "https://walled.example/2", ok: false, status: 403 }]);
  assert.deepEqual(calls.sort(), ["https://ok.example/1", "https://ok.example/3", "https://walled.example/2"]);
});

test("the probe passes only when every URL resolves, and fails a cell with no URL", async () => {
  const probe = createSourceProbe({ extractUrls, checkUrl: async (url) => ({ url, ok: true, status: 200 }) });
  assert.equal((await probe("https://a.example/1, https://b.example/2")).ok, true);
  const none = await probe("see the article");
  assert.equal(none.ok, false);
  assert.match(none.reason, /no http\(s\) URL/);
});

test("a check that rejects fails that URL only, for every article citing it", async () => {
  const probe = createSourceProbe({
    extractUrls,
    checkUrl: async (url) => {
      if (url.includes("boom")) throw new Error("ECONNRESET");
      return { url, ok: true, status: 200 };
    },
  });
  assert.equal((await probe("https://boom.example/1")).checked[0].status, "error: ECONNRESET");
  assert.equal((await probe("https://fine.example/1")).ok, true);
});

test("looksLikeEgressFailure: true only when no stepped-past source got an HTTP answer", () => {
  const b = (...statuses) => ({ unreachable: statuses.map((status) => ({ url: "https://x/y", status })) });
  assert.equal(looksLikeEgressFailure([b("timeout"), b("error: fetch failed", "network-policy-block, …")]), true);
  assert.equal(looksLikeEgressFailure([b("timeout"), b(403)]), false);
  assert.equal(looksLikeEgressFailure([b(403), b(429)]), false);
  assert.equal(looksLikeEgressFailure([]), false);
  assert.equal(looksLikeEgressFailure([{ unreachable: [] }]), false);
});
