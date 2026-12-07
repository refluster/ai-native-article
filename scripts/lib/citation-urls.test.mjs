// Tests for the citation-resolution gate (issue #673).
//
// `node:test`, reachable via `npm run test:scripts` (scripts/lib/*.test.mjs).
// `verifyCitationsResolve` takes an injectable `fetchImpl` so these run with
// no network access — the point of the regression is the gate's *logic*
// (which citations count as resolved, what a mixed pass/fail verdict looks
// like), not live reachability of any particular URL.

// citation-urls.mjs now issues a real fetch() of its own (the agent-proxy
// status probe, wf:dario's A1 finding on #726) — R-14 (check-proxy-bootstrap)
// follows transitive imports, so this test file is network-touching too.
import { ensureProxyAwareEntry } from "./proxy-bootstrap.mjs";
ensureProxyAwareEntry(import.meta.url);

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractCitationUrls, verifyCitationsResolve } from "./citation-urls.mjs";

test("extractCitationUrls finds a bare URL", () => {
  assert.deepEqual(extractCitationUrls("Some Source — https://example.com/a/b"), [
    "https://example.com/a/b",
  ]);
});

test("extractCitationUrls strips trailing sentence punctuation, not URL structure", () => {
  assert.deepEqual(extractCitationUrls("See https://example.com/path (accessed today)."), [
    "https://example.com/path",
  ]);
  // A trailing paren that is part of the URL's own path must survive — only
  // punctuation the surrounding prose added should be stripped.
  assert.deepEqual(extractCitationUrls("https://example.com/wiki/Foo_(bar)"), [
    "https://example.com/wiki/Foo_(bar)",
  ]);
});

test("extractCitationUrls de-duplicates and finds multiple sources", () => {
  const text = "One: https://a.example/1\nTwo: https://b.example/2\nAgain: https://a.example/1";
  assert.deepEqual(extractCitationUrls(text), ["https://a.example/1", "https://b.example/2"]);
});

test("extractCitationUrls returns [] for a citations file with no URL", () => {
  assert.deepEqual(extractCitationUrls("Reuters, 2026-09-01, page A1."), []);
});

test("verifyCitationsResolve fails when the text carries no URL at all", async () => {
  // This is the exact defect issue #673 named: a single non-empty character
  // ("x") passed the old non-empty-string check while citing nothing.
  const result = await verifyCitationsResolve("x", { fetchImpl: async () => {
    throw new Error("must not fetch — there is no URL to check");
  } });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no citation URL found/);
  assert.deepEqual(result.checked, []);
});

test("verifyCitationsResolve passes when every cited URL resolves (HEAD 200)", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method });
    return { ok: true, status: 200 };
  };
  const result = await verifyCitationsResolve("Source A: https://a.example/x\nSource B: https://b.example/y", { fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.checked.length, 2);
  assert.ok(result.checked.every((c) => c.ok));
  assert.ok(seen.every((s) => s.method === "HEAD"));
});

test("verifyCitationsResolve falls back to GET when a server rejects HEAD (405)", async () => {
  const methodsSeen = [];
  const fetchImpl = async (url, init) => {
    methodsSeen.push(init.method);
    if (init.method === "HEAD") return { ok: false, status: 405 };
    return { ok: true, status: 200 };
  };
  const result = await verifyCitationsResolve("https://example.com/head-not-allowed", { fetchImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(methodsSeen, ["HEAD", "GET"]);
});

test("verifyCitationsResolve fails and names the dead URL when one of several 404s", async () => {
  const fetchImpl = async (url) => {
    if (url === "https://example.com/dead") return { ok: false, status: 404 };
    return { ok: true, status: 200 };
  };
  const result = await verifyCitationsResolve(
    "Good: https://example.com/alive\nBad: https://example.com/dead",
    { fetchImpl },
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /1\/2 citation URL\(s\) do not resolve/);
  assert.match(result.reason, /https:\/\/example\.com\/dead \(404\)/);
});

test("verifyCitationsResolve treats a network error / timeout as non-resolving, not a crash", async () => {
  const fetchImpl = async () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  };
  const result = await verifyCitationsResolve("https://example.com/times-out", { fetchImpl, timeoutMs: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.checked[0].status, "timeout");
});

// wf:dario's A1 finding on #726: a CCR session's egress proxy denies some
// hosts outright, and that failure is indistinguishable at the `fetch()`
// layer from a genuinely dead URL — both throw the same bare error. The gate
// must not report the two identically once it has a way to tell them apart.
test("verifyCitationsResolve labels a plain network error distinctly from an egress-policy block", async () => {
  const fetchImpl = async () => {
    throw new Error("fetch failed");
  };
  const result = await verifyCitationsResolve("https://example.com/plain-network-error", {
    fetchImpl,
    probeProxyBlock: async () => null, // no proxy in this environment / host not in its recent failures
  });
  assert.equal(result.ok, false);
  assert.match(result.checked[0].status, /^error: fetch failed$/);
});

test("verifyCitationsResolve surfaces the agent proxy's own diagnosis when the proxy just rejected this exact host", async () => {
  const fetchImpl = async () => {
    throw new Error("fetch failed");
  };
  const seenHosts = [];
  const probeProxyBlock = async (url) => {
    seenHosts.push(url);
    return "gateway answered 502 to CONNECT (policy denial or upstream failure)";
  };
  const result = await verifyCitationsResolve("https://blocked.example/path", { fetchImpl, probeProxyBlock });
  assert.equal(result.ok, false);
  assert.match(result.checked[0].status, /network-policy-block, not a confirmed dead link/);
  assert.match(result.checked[0].status, /policy denial or upstream failure/);
  assert.deepEqual(seenHosts, ["https://blocked.example/path"]);
});

test("verifyCitationsResolve never lets a failed proxy-status probe itself crash the check", async () => {
  const fetchImpl = async () => {
    throw new Error("fetch failed");
  };
  const probeProxyBlock = async () => {
    throw new Error("status endpoint unreachable");
  };
  // Exercised indirectly: a real bug here would surface as an unhandled
  // rejection / thrown error out of verifyCitationsResolve, not a status
  // string, so asserting the call resolves at all is the regression this
  // guards.
  const result = await verifyCitationsResolve("https://example.com/probe-itself-fails", {
    fetchImpl,
    probeProxyBlock,
  });
  assert.equal(result.ok, false);
  assert.match(result.checked[0].status, /^error: fetch failed$/);
});

// wf:ren's B1 finding on #726, cycle 2: `defaultProxyBlockProbe` reads
// `process.env.HTTPS_PROXY || process.env.https_proxy` — clearing only the
// uppercase var leaves the lowercase one (set in this sandbox, and in any
// real CCR session per proxy-bootstrap.mjs) to satisfy the "proxy configured"
// check, so the claimed no-op path never actually ran; the test passed
// before only because the live call it made happened to return no match, not
// because the early return fired. Both casings are now cleared, and a
// fetch stub proves the early return fires (no network call reaches it) —
// the assertion no longer depends on a reachable proxy endpoint.
test("the real (non-injected) proxy probe is a no-op when HTTPS_PROXY/https_proxy are both unset (local dev / CI)", async () => {
  const originalProxy = process.env.HTTPS_PROXY;
  const originalProxyLower = process.env.https_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  const originalFetch = global.fetch;
  let fetchCalled = false;
  global.fetch = async () => {
    fetchCalled = true;
    throw new Error("must not fetch — no proxy configured, the probe must return before ever calling fetch");
  };
  try {
    const fetchImpl = async () => {
      throw new Error("fetch failed");
    };
    // No `probeProxyBlock` override — exercises the real default, which must
    // stay inert (return null, not throw or hang) outside a proxied session.
    const result = await verifyCitationsResolve("https://example.com/no-proxy-env", { fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.checked[0].status, /^error: fetch failed$/);
    // wf:ren's B1 (cycle 3): defaultProxyBlockProbe's own `catch { return
    // null; }` swallows the stub's thrown error too, so the two assertions
    // above alone converge on the identical status whether the env-guard
    // returned early or was deleted and the resulting fetch failure was
    // caught downstream instead. Assert directly that fetch was never
    // reached — the only signal that actually distinguishes "guard fired"
    // from "guard is silently broken".
    assert.equal(fetchCalled, false, "defaultProxyBlockProbe must return before calling fetch when no proxy is configured");
  } finally {
    if (originalProxy !== undefined) process.env.HTTPS_PROXY = originalProxy;
    else delete process.env.HTTPS_PROXY;
    if (originalProxyLower !== undefined) process.env.https_proxy = originalProxyLower;
    else delete process.env.https_proxy;
    global.fetch = originalFetch;
  }
});

// wf:ren's B2 finding on #726, cycle 2: every prior test exercised
// `verifyCitationsResolve`'s wiring around an *injected* `probeProxyBlock` —
// the real matching logic inside `defaultProxyBlockProbe` itself (host/port
// equality, the `withinMs` recency arithmetic, the `connect_rejected` kind
// filter, parsing `recentRelayFailures[]`) never ran against a realistic
// payload. These two tests mock the status-endpoint `fetch` directly and
// exercise the real (non-injected) default probe.
test("the real proxy-status probe matches a recent connect_rejected entry for the exact host, and ignores non-matching entries in the same response", async () => {
  const originalProxy = process.env.HTTPS_PROXY;
  const originalProxyLower = process.env.https_proxy;
  process.env.HTTPS_PROXY = "http://127.0.0.1:9999";
  delete process.env.https_proxy;
  const originalFetch = global.fetch;
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - 60_000).toISOString(); // outside the default 30s window
  global.fetch = async (url) => {
    assert.equal(url, "http://127.0.0.1:9999/__agentproxy/status");
    return {
      ok: true,
      json: async () => ({
        recentRelayFailures: [
          // Wrong host — must not match.
          { host: "other.example:443", kind: "connect_rejected", ts: now, detail: "wrong host" },
          // Right host, wrong kind — must not match.
          { host: "blocked.example:443", kind: "timeout", ts: now, detail: "wrong kind" },
          // Right host and kind, but stale — must not match.
          { host: "blocked.example:443", kind: "connect_rejected", ts: stale, detail: "stale" },
          // The real match: right host, right kind, recent.
          {
            host: "blocked.example:443",
            kind: "connect_rejected",
            ts: now,
            detail: "gateway answered 502 to CONNECT (policy denial or upstream failure)",
          },
        ],
      }),
    };
  };
  try {
    const fetchImpl = async () => {
      throw new Error("fetch failed");
    };
    const result = await verifyCitationsResolve("https://blocked.example/path", { fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.checked[0].status, /network-policy-block, not a confirmed dead link/);
    assert.match(result.checked[0].status, /policy denial or upstream failure/);
  } finally {
    if (originalProxy !== undefined) process.env.HTTPS_PROXY = originalProxy;
    else delete process.env.HTTPS_PROXY;
    if (originalProxyLower !== undefined) process.env.https_proxy = originalProxyLower;
    else delete process.env.https_proxy;
    global.fetch = originalFetch;
  }
});

test("the real proxy-status probe returns no diagnosis when nothing in recentRelayFailures matches", async () => {
  const originalProxy = process.env.HTTPS_PROXY;
  const originalProxyLower = process.env.https_proxy;
  process.env.HTTPS_PROXY = "http://127.0.0.1:9999";
  delete process.env.https_proxy;
  const originalFetch = global.fetch;
  const now = new Date().toISOString();
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      recentRelayFailures: [
        { host: "other.example:443", kind: "connect_rejected", ts: now, detail: "wrong host" },
      ],
    }),
  });
  try {
    const fetchImpl = async () => {
      throw new Error("fetch failed");
    };
    const result = await verifyCitationsResolve("https://not-blocked.example/path", { fetchImpl });
    assert.equal(result.ok, false);
    // No matching entry -> falls back to the bare fetch error, not the
    // proxy-block diagnosis.
    assert.match(result.checked[0].status, /^error: fetch failed$/);
  } finally {
    if (originalProxy !== undefined) process.env.HTTPS_PROXY = originalProxy;
    else delete process.env.HTTPS_PROXY;
    if (originalProxyLower !== undefined) process.env.https_proxy = originalProxyLower;
    else delete process.env.https_proxy;
    global.fetch = originalFetch;
  }
});

// ML-041 (c), operator decision 2026-12-07: the guard reaches a source the same
// way fetchSourceBody does — browser-like headers, GET after a failed HEAD, and
// the r.jina.ai reader when the publisher refuses the request. A bot wall's
// 403 used to read as a dead link and stepped the article past on every fire.
const READER = "https://r.jina.ai/";
const reply = (status, body = "") => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test("verifyCitationsResolve sends browser-like headers on the direct request", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init.headers ?? {});
    return reply(200);
  };
  const result = await verifyCitationsResolve("https://example.com/a", { fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.checked[0].via, "direct");
  assert.match(seen[0]["user-agent"], /Mozilla\/5\.0/);
  assert.ok(seen[0].accept);
});

test("verifyCitationsResolve retries a non-2xx HEAD as GET before judging", async () => {
  const methods = [];
  const fetchImpl = async (url, init) => {
    methods.push(init.method);
    return init.method === "HEAD" ? reply(403) : reply(200);
  };
  const result = await verifyCitationsResolve("https://walled.example/story", { fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.checked[0].via, "direct");
  assert.deepEqual(methods, ["HEAD", "GET"]);
});

test("verifyCitationsResolve accepts a bot-walled 403 when the reader reaches the page", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith(READER)) return reply(200, "Title: Story\n\nMarkdown Content:\nThe article text.");
    return reply(403, "<html>Access denied</html>");
  };
  const result = await verifyCitationsResolve("TechCrunch — https://walled.example/2026/story/", { fetchImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(result.checked[0], { url: "https://walled.example/2026/story/", ok: true, status: 403, via: "reader" });
  assert.equal(urls.at(-1), `${READER}https://walled.example/2026/story/`);
});

test("verifyCitationsResolve tries the reader for 401 and 429 too", async () => {
  for (const status of [401, 429]) {
    const fetchImpl = async (url) => (url.startsWith(READER) ? reply(200, "text") : reply(status));
    const result = await verifyCitationsResolve(`https://refuse-${status}.example/x`, { fetchImpl });
    assert.equal(result.ok, true, `status ${status}`);
    assert.equal(result.checked[0].via, "reader");
  }
});

test("verifyCitationsResolve never asks the reader to vouch for a 404 or 410", async () => {
  for (const status of [404, 410]) {
    let readerAsked = false;
    const fetchImpl = async (url) => {
      if (url.startsWith(READER)) {
        readerAsked = true;
        return reply(200, "text");
      }
      return reply(status);
    };
    const result = await verifyCitationsResolve(`https://gone.example/${status}`, { fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.checked[0].status, status);
    assert.equal(readerAsked, false);
  }
});

test("verifyCitationsResolve rejects a 2xx reader answer that is not the page, keeping the numeric status", async () => {
  const bodies = [
    "Warning: Target URL returned error 403: Forbidden",
    "Warning: This page maybe requiring CAPTCHA, please make sure you are authorized to access this page.",
    "   ",
  ];
  for (const body of bodies) {
    const fetchImpl = async (url) => (url.startsWith(READER) ? reply(200, body) : reply(403));
    const result = await verifyCitationsResolve("https://walled.example/x", { fetchImpl });
    assert.equal(result.ok, false, body);
    // A number, not a string: podcast-queue.mjs reads it as "the source answered".
    assert.equal(result.checked[0].status, 403);
    assert.equal(result.checked[0].reader, "not-the-page");
    assert.match(result.reason, /\(403; reader not-the-page\)/);
  }
});

test("verifyCitationsResolve names the reader's anonymous-access block instead of retrying it", async () => {
  let readerCalls = 0;
  const fetchImpl = async (url) => {
    if (!url.startsWith(READER)) return reply(403);
    readerCalls += 1;
    return reply(403, '{"name":"AbuseAlleviationError","status":40305}');
  };
  const result = await verifyCitationsResolve("https://walled.example/anon", { fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.checked[0].status, 403);
  assert.equal(result.checked[0].reader, "anon-blocked");
  assert.equal(readerCalls, 1);
});

test("verifyCitationsResolve retries a throttled reader once when the deadline allows", async () => {
  let readerCalls = 0;
  const fetchImpl = async (url) => {
    if (!url.startsWith(READER)) return reply(403);
    readerCalls += 1;
    return readerCalls === 1 ? reply(429, "slow down") : reply(200, "the page");
  };
  const result = await verifyCitationsResolve("https://walled.example/busy", { fetchImpl, timeoutMs: 10_000 });
  assert.equal(result.ok, true);
  assert.equal(result.checked[0].via, "reader");
  assert.equal(readerCalls, 2);
});

test("verifyCitationsResolve does not retry a throttled reader past the URL's deadline", async () => {
  let readerCalls = 0;
  const fetchImpl = async (url) => {
    if (!url.startsWith(READER)) return reply(403);
    readerCalls += 1;
    return reply(429, "slow down");
  };
  const result = await verifyCitationsResolve("https://walled.example/busy2", { fetchImpl, timeoutMs: 1_000 });
  assert.equal(result.ok, false);
  assert.equal(result.checked[0].reader, "throttled");
  assert.equal(readerCalls, 1);
});

test("verifyCitationsResolve holds ONE deadline per URL across every leg, the reader body included", async () => {
  // HEAD and GET are refused at once; the reader answers 200 but its body
  // never arrives. The URL must still settle at about timeoutMs.
  const fetchImpl = async (url) => {
    if (!url.startsWith(READER)) return reply(403);
    return { ok: true, status: 200, text: () => new Promise(() => {}) };
  };
  const started = Date.now();
  const result = await verifyCitationsResolve("https://walled.example/stall", { fetchImpl, timeoutMs: 200 });
  const took = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.checked[0].status, 403);
  assert.equal(result.checked[0].reader, "timeout");
  assert.ok(took < 1_000, `took ${took} ms`);
});

test("verifyCitationsResolve settles a hung direct leg at the deadline even if fetchImpl ignores the signal", async () => {
  const fetchImpl = async () => new Promise(() => {});
  const started = Date.now();
  const result = await verifyCitationsResolve("https://hangs.example/x", { fetchImpl, timeoutMs: 100 });
  assert.equal(result.checked[0].status, "timeout");
  assert.ok(Date.now() - started < 1_000);
});

test("verifyCitationsResolve fails a refused URL when the reader itself is refused or throws", async () => {
  for (const reader of [async () => reply(403, "blocked"), async () => { throw new Error("fetch failed"); }]) {
    const fetchImpl = async (url) => (url.startsWith(READER) ? reader() : reply(403));
    const result = await verifyCitationsResolve("https://walled.example/y", { fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.checked[0].status, 403);
  }
});

test("verifyCitationsResolve accepts a direct network error when the reader reaches the page", async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith(READER)) return reply(200, "text");
    throw new Error("fetch failed");
  };
  const result = await verifyCitationsResolve("https://unreachable-direct.example/z", {
    fetchImpl,
    probeProxyBlock: async () => {
      throw new Error("must not probe — the reader already reached it");
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.checked[0].via, "reader");
  // The direct leg's own answer, not a made-up 200.
  assert.equal(result.checked[0].status, "error: fetch failed");
});
