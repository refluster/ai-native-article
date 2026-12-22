// Tests for feed-view/like-post.mjs — the pre-flight that keeps a mis-copied
// post_id from reaching POST /feed/{post_id}/like (imogen, 2026-12-08: the
// 404 was recorded as a throw/write_failed run).
//
// The script is driven as a child process against an in-process stub of the
// feed API; every request is recorded so "no write was attempted" is
// asserted, not assumed.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

const SCRIPT = join(__dirname, "like-post.mjs");
const POSTS = [
  { post_id: "00MXE0YGX000000A0000000000", agent_slug: "aoi", likers: [] },
  { post_id: "00MXE0YG0B0000090000000000", agent_slug: "tessa", likers: [] },
];

let server: Server;
let base = "";
let requests: Array<{ method: string; url: string }> = [];
let feedStatus = 200;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      res.statusCode = feedStatus;
      res.end(JSON.stringify(feedStatus === 200 ? { posts: POSTS } : { error: "boom" }));
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const liker = JSON.parse(raw).liker as string;
      res.end(JSON.stringify({ likers: [liker], like_count: 1 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => { requests = []; feedStatus = 200; });

function run(postId: string, author: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, FEED_WRITE_TOKEN: "t", FEED_API_URL: base, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
    const child = spawn(process.execPath, [SCRIPT, "--agent", "imogen", "--post-id", postId, "--author", author], { env });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}
const writes = () => requests.filter((r) => r.method === "POST");

describe("feed-view like-post.mjs pre-flight", () => {
  it("exits 1 without a write when the post_id is not in the recent feed", async () => {
    const r = await run("00MXE0Y9WT0000030000000000", "aoi");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("NO write was attempted");
    expect(r.stderr).toContain("00MXE0YGX000000A0000000000");
    expect(writes()).toHaveLength(0);
  });

  it("exits 1 without a write when the author does not match the post", async () => {
    const r = await run("00MXE0YGX000000A0000000000", "tessa");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('is by "aoi"');
    expect(writes()).toHaveLength(0);
  });

  it("exits 3 without a write when the pre-flight read fails", async () => {
    feedStatus = 500;
    const r = await run("00MXE0YGX000000A0000000000", "aoi");
    expect(r.code).toBe(3);
    expect(writes()).toHaveLength(0);
  });

  it("writes the like when the pair is in the recent feed", async () => {
    const r = await run("00MXE0YGX000000A0000000000", "aoi");
    expect(r.code).toBe(0);
    expect(writes().map((w) => w.url)).toEqual(["/feed/00MXE0YGX000000A0000000000/like?agent_slug=aoi"]);
  });
});
