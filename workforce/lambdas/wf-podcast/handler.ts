// wf-podcast — the deterministic podcast production/distribution Lambda
// (Epic-017 Stories 5 & 6; ADR-0016). It runs on the DEFAULT Lambda surface
// (R-N1) because it performs NO agent reasoning — synthesis and feed assembly
// are deterministic. Two routes on the IAM-authorized HttpApi:
//
//   POST /podcast/synthesize  {slug?}        — Story 5 (kickoff)
//       Start an Amazon Polly async task (Neural JA, per-cast voice) for up to
//       BATCH_LIMIT oldest `approved` episodes and return 202 immediately with
//       the task handles. Polly — not the Lambda — does the waiting, so the
//       call never approaches the API Gateway HTTP-API hard 30s integration
//       timeout (the old path polled Polly to completion inside the request and
//       a real batch ran ~55s → the HTTP API 503'd at 30s even though the
//       synthesis succeeded).
//   POST /podcast/synthesize  {finalize:[…]} — Story 5 (finalize poll)
//       The caller echoes the kickoff handles back; for each completed Polly
//       task we copy the MP3 to the public podcast/audio/ key and write
//       audioUrl + podcastStatus=audio-ready to Notion. Returns {done,pending}.
//       No per-Lambda nested invocation (R-N1): the taskId is the only state,
//       carried by the caller; GetSpeechSynthesisTask is the status check.
//
//   POST /podcast/rss                  — Story 6
//       Build the podcast RSS from every audio-ready/published episode
//       (enclosure = the public MP3, <description> = the mandatory citations,
//       GUID = the MP3's basename) and write it to the public podcast/feed.xml.
//
// Auth: IAM (the HttpApi authorizer), invoked by the operator/orchestrator who
// hold AWS credentials — no new project credential type (the synthesis/RSS
// skills SigV4-sign their POST, the register.mjs pattern). The Notion token is
// the shared `wf/notion` secret (apiKey + databaseId) via IAM → Secrets
// Manager — no new credential type there either.
//
// Fail loud (C-4): a Polly/S3/Notion error throws → 500 + the alarm fires. A
// degraded synthesis never silently lands a broken episode.

import {
  PollyClient,
  StartSpeechSynthesisTaskCommand,
  GetSpeechSynthesisTaskCommand,
} from "@aws-sdk/client-polly";
import {
  S3Client,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

import { getSecret } from "../shared/secrets.js";
import { buildPodcastRss, type PodcastEpisode } from "./rss.js";
import { podcastBacklog } from "./backlog.js";
import { daysSince, podcastStallVerdict, type PodcastStallVerdict } from "./stall.js";
import { podcastSteppedPast, steppedPastMessage, type PodcastSteppedPast } from "./stepped-past.js";
import { notify } from "../shared/notify.js";
import {
  DEFAULT_MODEL,
  DEFAULT_HISS_LIMITS,
  DEFAULT_RATE_BAND,
  DEFAULT_STYLE,
  GeminiTtsError,
  assertDuration,
  assertNoHiss,
  chunkScript,
  encodeMp3,
  parseWav,
  pcmSeconds,
  synthesisKey,
  synthesizeChunk,
  wavFile,
} from "./gemini-tts.js";
import { normalizeChunks } from "./normalize.js";

const NOTION_VERSION = "2022-06-28";
const NOTION_API = "https://api.notion.com/v1";

// The Notion credential is the project-scoped integration token (shape
// {apiKey}); the DB id is a NON-secret constant (the unified Articles DB,
// already committed in the article-level2 scripts + the pipeline) — overridable
// for tests. This mirrors how the article-level2 scripts resolve Notion: apiKey
// from the credential, DB id as a constant.
const NOTION_SECRET_ID =
  process.env.NOTION_SECRET_ID ?? "wf/projects/agent-workforce/notion.integration_token";
const UNIFIED_DB_ID = process.env.NOTION_DB_ID ?? "34fd0f0b-e61e-817a-9f6b-dc65b0d5b4cc";

const BUCKET = process.env.BUCKET_NAME ?? "";
// The public base URL the MP3/feed are served from (CloudFront/OAC over the
// wf bucket's podcast/* prefix — the bucket itself stays private, ADR-0016).
const PUBLIC_BASE = (process.env.PODCAST_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
const SITE_BASE = (process.env.PODCAST_SITE_BASE_URL ?? "https://kohuehara.xyz/ai-native-article").replace(/\/+$/, "");

// JA Neural voice pool — one chosen at random per cast (Epic-017 D1/Q6) when
// the Producer (odette) hasn't set a per-episode `podcastVoice`. These are the
// Amazon Polly voices that support the `neural` engine for ja-JP.
const JA_NEURAL_VOICES = ["Takumi", "Kazuha", "Tomoko"];

// TTS engine (ADR-0043). `gemini` = Gemini 3.8 Flash TTS, chunked + resumable;
// `polly` = the ADR-0016 path, kept intact as the one-env-var rollback.
const TTS_ENGINE = (process.env.PODCAST_TTS_ENGINE ?? "polly").toLowerCase();
const GEMINI_SECRET_ID = process.env.GEMINI_SECRET_ID ?? "wf/projects/agent-workforce/gemini.api_key";
const GEMINI_MODEL = process.env.GEMINI_TTS_MODEL ?? DEFAULT_MODEL;
const GEMINI_STYLE = process.env.GEMINI_TTS_STYLE ?? DEFAULT_STYLE;
// Max 字 per Gemini request. 2,400字 ≈ 7 min of audio: well inside the length
// where the PoC heard/measured progressive hiss (a 15-min request degraded
// from ~8 min; a 10.7-min one stayed clean), ~2 requests for a median episode
// (free tier = 10 requests/day), ~60–120 s latency per request (ADR-0043).
const GEMINI_CHUNK_CHARS = Number(process.env.GEMINI_CHUNK_CHARS ?? "2400");
// Chunks synthesised in parallel per wave.
const GEMINI_CONCURRENCY = Number(process.env.GEMINI_CONCURRENCY ?? "2");
// Don't start a new wave with less than this much invocation time left (a
// 2,400字 request ≈ 60–120 s, possibly twice with a guard retake, + MP3
// encode + S3/Notion).
const GEMINI_WAVE_RESERVE_MS = Number(process.env.GEMINI_WAVE_RESERVE_MS ?? "300000");
const GEMINI_MP3_KBPS = Number(process.env.GEMINI_MP3_KBPS ?? "64");
const GEMINI_RATE_BAND = {
  minJiPerMin: Number(process.env.GEMINI_MIN_JI_PER_MIN ?? DEFAULT_RATE_BAND.minJiPerMin),
  maxJiPerMin: Number(process.env.GEMINI_MAX_JI_PER_MIN ?? DEFAULT_RATE_BAND.maxJiPerMin),
};
// The `podcastVoice` casting names (Odette's pool, set by podcast-publish) keep
// their meaning across engines: each maps to a Gemini voice, so the casting
// skill, set-params.mjs and existing Notion values need no change.
const GEMINI_HISS_LIMITS = {
  maxDb: Number(process.env.GEMINI_HISS_MAX_DB ?? DEFAULT_HISS_LIMITS.maxDb),
  maxRiseDb: Number(process.env.GEMINI_HISS_MAX_RISE_DB ?? DEFAULT_HISS_LIMITS.maxRiseDb),
};
// Re-synthesise a chunk this many extra times when a quality guard (rate band
// / hiss) rejects it — TTS is non-deterministic, a fresh take usually passes.
const GEMINI_GUARD_RETRIES = Number(process.env.GEMINI_GUARD_RETRIES ?? "1");
const GEMINI_VOICE_MAP: Record<string, string> = JSON.parse(
  process.env.GEMINI_VOICE_MAP ?? '{"Takumi":"Charon","Kazuha":"Kore","Tomoko":"Aoede"}',
);

// Per-run batch cap (operator: "1回の実施で5記事/podcastを上限"). synthesize and
// publish each process at most this many episodes per call.
// A malformed numeric env var fails the cold start loudly (C-4) instead of
// becoming NaN, which compares false with every number and would silently
// turn off any limit built from it.
export function envInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  // Digits only: Number() would also accept "1e3", "0x10" and "0b11".
  const n = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`${name}=${JSON.stringify(raw)} is not an integer >= ${min}`);
  }
  return n;
}
const BATCH_LIMIT = envInt("PODCAST_BATCH_LIMIT", 5, 1);
// Days an uncovered analysis article may wait, with nothing in flight, before
// /podcast/publish calls the queue stalled (stall.ts; ML-041).
const STALL_DAYS = envInt("PODCAST_STALL_DAYS", 4, 1);

// Show-level Spotify metadata. Cover art + an owner email are required for a
// publishable show; defaults point at the CloudFront-served cover.
const COVER_URL = process.env.PODCAST_COVER_URL ?? (PUBLIC_BASE ? `${PUBLIC_BASE}/podcast/cover.png` : "");
const CATEGORY = process.env.PODCAST_CATEGORY ?? "Technology";
const OWNER_NAME = process.env.PODCAST_OWNER_NAME ?? "kohuehara";
const OWNER_EMAIL = process.env.PODCAST_OWNER_EMAIL ?? "";

const PREFIX_AUDIO = "podcast/audio";
const FEED_KEY = "podcast/feed.xml";

const polly = new PollyClient({});
const s3 = new S3Client({});

interface ProxyEventV2 {
  rawPath?: string;
  requestContext?: { http?: { path?: string; method?: string } };
  body?: string | null;
  isBase64Encoded?: boolean;
}
interface ProxyResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}

const json = (statusCode: number, obj: unknown): ProxyResult => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(obj),
});

// ── Notion helpers (the unified Articles DB; podcast properties from Story 4) ─

async function notionHeaders(): Promise<{ apiKey: string; databaseId: string }> {
  const sec = await getSecret<{ apiKey?: string }>(NOTION_SECRET_ID);
  const apiKey = sec?.apiKey;
  if (!apiKey) throw new Error(`${NOTION_SECRET_ID} secret missing apiKey`);
  return { apiKey, databaseId: UNIFIED_DB_ID };
}

async function notionFetch(apiKey: string, path: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(`${NOTION_API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${apiKey}`,
      "notion-version": NOTION_VERSION,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`notion ${res.status} ${path}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

type NotionPage = { id: string; created_time?: string; properties?: Record<string, any> };

function propText(prop: any): string {
  if (!prop) return "";
  switch (prop.type) {
    case "title": return (prop.title ?? []).map((t: any) => t.plain_text).join("");
    case "rich_text": return (prop.rich_text ?? []).map((t: any) => t.plain_text).join("");
    case "date": return prop.date?.start ?? "";
    case "url": return prop.url ?? "";
    case "select": return prop.select?.name ?? "";
    case "status": return prop.status?.name ?? "";
    case "multi_select": return (prop.multi_select ?? []).map((o: any) => o.name).join(", ");
    default: return "";
  }
}

async function queryAll(apiKey: string, databaseId: string): Promise<NotionPage[]> {
  const pages: NotionPage[] = [];
  let cursor: string | undefined;
  do {
    const data = (await notionFetch(apiKey, `/databases/${databaseId}/query`, {
      method: "POST",
      body: JSON.stringify(cursor ? { start_cursor: cursor, page_size: 100 } : { page_size: 100 }),
    })) as { results?: NotionPage[]; has_more?: boolean; next_cursor?: string };
    pages.push(...(data.results ?? []));
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return pages;
}

// The LAST 12 hex of the page id — the reader site's rule
// (newsletter/pipeline/fetchers/notion.mjs). Never the first 12: this
// workspace's ids are `XXXd0f0b-e61e-8…`, so the head is a time prefix plus a
// workspace constant and every page created the same day shares it. The old
// head-based slug gave same-day episodes one GUID and one MP3 key — later
// syntheses overwrote earlier audio and Spotify dropped every duplicated GUID.
export function slugFromId(id: string): string {
  return id.replace(/-/g, "").slice(-12);
}
function pageSlug(p: NotionPage): string {
  return propText(p.properties?.LegacySlug) || slugFromId(p.id);
}

// An episode's feed GUID is the basename of the MP3 its audioUrl points at, not
// a slug recomputed from the page: the audio key is fixed when the episode is
// synthesised, so already-ingested episodes keep their GUID whatever the slug
// rule later becomes.
export function episodeGuid(audioUrl: string, fallback: string): string {
  const m = /\/([^/?#]+)\.mp3(?:[?#].*)?$/.exec(audioUrl);
  return m?.[1] ? decodeURIComponent(m[1]) : fallback;
}

// Refuse to overwrite another episode's audio. Every MP3 is written with its
// page id as `page-id` metadata; an existing object owned by a different page
// is a slug collision and fails loud (C-4). A pre-metadata object is accepted
// only when it is this page's own current audio (a re-synthesis).
//
// Existence is decided by ListObjectsV2 (exact-key match), never by a
// HeadObject 404: whether S3 answers a missing key with 404 or 403 depends on
// the role's s3:ListBucket reach, and this role's ListBucket is conditioned on
// s3:prefix, which a list request carries and a HeadObject does not. HeadObject
// then runs only on a key known to exist, so any error it throws is real.
async function claimAudioKey(apiKey: string, pageId: string, key: string): Promise<void> {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: key, MaxKeys: 10 }));
  if (!(listed.Contents ?? []).some((o) => o.Key === key)) return;
  const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
  const owner = head.Metadata?.["page-id"] ?? "";
  if (owner === pageId) return;
  if (owner === "") {
    const page = (await notionFetch(apiKey, `/pages/${pageId}`, { method: "GET" })) as NotionPage;
    if (propText(page.properties?.audioUrl).endsWith(`/${key}`)) return;
  }
  throw new Error(`audio key ${key} already holds another episode's audio (owner ${owner || "unknown"}) — refusing to overwrite it for page ${pageId}`);
}

async function patchPodcast(apiKey: string, pageId: string, props: Record<string, unknown>): Promise<void> {
  await notionFetch(apiKey, `/pages/${pageId}`, {
    method: "PATCH",
    body: JSON.stringify({ properties: props }),
  });
}

// ── Script → plain text for TTS (strip markdown so Polly reads prose) ────────
function scriptToPlainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " ")        // code fences
    .replace(/`([^`]*)`/g, "$1")            // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")  // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links → text
    .replace(/^#{1,6}\s+/gm, "")            // headings
    .replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, "$1") // emphasis
    .replace(/^\s*[-*+]\s+/gm, "")          // bullets
    .replace(/^\s*>\s?/gm, "")              // blockquotes
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ── Story 5: synthesise approved episodes → audio-ready (kickoff + finalize) ──
//
// The waiting happens INSIDE Amazon Polly's async task service, never inside
// the Lambda request, so every HTTP call stays well under the API Gateway
// HTTP-API hard 30s integration timeout. No per-Lambda nested invocation is
// introduced (R-N1): the Polly taskId is the only state, carried by the caller
// between the 202 kickoff and the finalize polls.

// `engine` absent = a Polly handle (the pre-ADR-0043 shape). A Gemini handle
// carries no task id: its progress lives in S3 as per-chunk WAVs.
type SynthHandle = { pageId: string; slug: string; taskId?: string; voiceId?: string; engine?: "polly" | "gemini" };

// Start one Polly task for an approved episode and return the handle the caller
// echoes back on each finalize poll. Does NOT wait for completion.
async function startSynthesis(page: NotionPage): Promise<SynthHandle> {
  const theSlug = pageSlug(page);
  const script = propText(page.properties?.podcastScript);
  const plain = scriptToPlainText(script);
  if (plain.length < 200) {
    throw new Error(`podcastScript for ${theSlug} is ${plain.length} chars after strip — refusing to synthesise a truncated/empty episode (C-1)`);
  }

  // Voice: the Producer (odette) may set `podcastVoice` per episode; otherwise
  // one is chosen at random from the JA Neural pool (D1/Q6). An unknown value
  // falls back to random rather than failing the cast.
  const casted = propText(page.properties?.podcastVoice).trim();

  if (TTS_ENGINE === "gemini") {
    // Nothing to start: the finalize polls synthesise chunk by chunk.
    const names = Object.keys(GEMINI_VOICE_MAP);
    const voiceId = names.includes(casted) ? casted : names[Math.floor(Math.random() * names.length)];
    return { pageId: page.id, slug: theSlug, voiceId, engine: "gemini" };
  }

  const voiceId = JA_NEURAL_VOICES.includes(casted)
    ? casted
    : JA_NEURAL_VOICES[Math.floor(Math.random() * JA_NEURAL_VOICES.length)];
  const tmpPrefix = `podcast/audio/tmp/${theSlug}-`;

  const started = await polly.send(
    new StartSpeechSynthesisTaskCommand({
      Engine: "neural",
      LanguageCode: "ja-JP",
      OutputFormat: "mp3",
      VoiceId: voiceId as any,
      TextType: "text",
      Text: plain,
      OutputS3BucketName: BUCKET,
      OutputS3KeyPrefix: tmpPrefix,
    }),
  );
  const taskId = started.SynthesisTask?.TaskId;
  if (!taskId) throw new Error(`Polly StartSpeechSynthesisTask returned no TaskId for ${theSlug}`);
  return { pageId: page.id, slug: theSlug, taskId, voiceId };
}

// Finalize one started task: if Polly has completed it, copy the MP3 to the
// clean public key and flip Notion to audio-ready; if Polly failed, throw
// (C-4). Idempotent — re-running on a finished episode overwrites the same key
// and re-patches the same status. Returns {done:false} while still in progress.
async function finalizeOne(apiKey: string, h: SynthHandle): Promise<Record<string, unknown>> {
  if (!h.taskId) throw new Error(`Polly handle for ${h.slug} carries no taskId`);
  const got = await polly.send(new GetSpeechSynthesisTaskCommand({ TaskId: h.taskId }));
  const status = got.SynthesisTask?.TaskStatus;
  if (status === "failed") {
    throw new Error(`Polly task ${h.taskId} (${h.slug}) failed: ${got.SynthesisTask?.TaskStatusReason ?? "unknown"}`);
  }
  if (status !== "completed") {
    return { pageId: h.pageId, slug: h.slug, status: status ?? "inProgress", done: false };
  }

  // OutputUri is https://s3.<region>.amazonaws.com/<bucket>/<key>. Copy it to
  // the clean public path podcast/audio/{slug}.mp3.
  const outputUri = got.SynthesisTask?.OutputUri;
  if (!outputUri) throw new Error(`Polly task ${h.taskId} (${h.slug}) completed without an OutputUri`);
  const srcKey = decodeURIComponent(new URL(outputUri).pathname.replace(new RegExp(`^/${BUCKET}/`), "").replace(/^\//, ""));
  const destKey = `${PREFIX_AUDIO}/${h.slug}.mp3`;
  await claimAudioKey(apiKey, h.pageId, destKey);
  await s3.send(new CopyObjectCommand({
    Bucket: BUCKET,
    CopySource: `/${BUCKET}/${srcKey}`,
    Key: destKey,
    ContentType: "audio/mpeg",
    Metadata: { "page-id": h.pageId },
    MetadataDirective: "REPLACE",
  }));
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: srcKey })).catch(() => { /* best-effort temp cleanup */ });

  const audioUrl = `${PUBLIC_BASE}/${destKey}`;
  await patchPodcast(apiKey, h.pageId, {
    audioUrl: { url: audioUrl },
    podcastStatus: { status: { name: "audio-ready" } },
  });
  return { pageId: h.pageId, slug: h.slug, voiceId: h.voiceId, audioUrl, status: "audio-ready", done: true };
}

// ── Gemini engine (ADR-0043): resumable, chunked synthesis ───────────────────
//
// One Gemini request takes 30 s–4 min (ADR-0043 PoC), so this path does NOT
// run behind the HTTP-API (30 s hard limit): synthesize.mjs invokes the
// function directly (lambda:InvokeFunction, ≤15 min) with the kickoff handles.
// Each invocation (1) re-derives every handle's chunk plan from the Notion
// script, (2) lists the chunk WAVs already in S3 under a content-hashed tmp
// prefix, (3) synthesises waves of ≤GEMINI_CONCURRENCY missing chunks while
// invocation time remains, and (4) stitches any episode whose chunks are all
// present into podcast/audio/{slug}.mp3 → audio-ready. S3 is the only progress
// state (R-N2), so script length is unbounded and a timeout / daily-quota stop
// loses nothing — the next invocation (or tomorrow's run) resumes. The caller
// invokes; the Lambda never invokes itself (R-N1).

type GeminiPlan = { h: SynthHandle; voice: string; chunks: string[]; prefix: string; have: Set<number> };

async function geminiApiKey(): Promise<string> {
  const sec = await getSecret<{ apiKey?: string }>(GEMINI_SECRET_ID);
  if (!sec?.apiKey) throw new Error(`${GEMINI_SECRET_ID} secret missing apiKey`);
  return sec.apiKey;
}

async function planGemini(notionKey: string, h: SynthHandle): Promise<GeminiPlan> {
  const page = (await notionFetch(notionKey, `/pages/${h.pageId}`, { method: "GET" })) as NotionPage;
  const plain = scriptToPlainText(propText(page.properties?.podcastScript));
  if (plain.length < 200) {
    throw new Error(`podcastScript for ${h.slug} is ${plain.length} chars after strip — refusing to synthesise a truncated/empty episode (C-1)`);
  }
  const voice = GEMINI_VOICE_MAP[h.voiceId ?? ""];
  if (!voice) throw new Error(`no Gemini voice mapped for cast "${h.voiceId}" (${h.slug}) — check GEMINI_VOICE_MAP`);
  const chunks = chunkScript(plain, GEMINI_CHUNK_CHARS);
  const key = synthesisKey({ model: GEMINI_MODEL, voice, style: GEMINI_STYLE, text: plain, maxChars: GEMINI_CHUNK_CHARS });
  const prefix = `${PREFIX_AUDIO}/tmp/${h.slug}-${key}/`;
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
  const have = new Set<number>();
  for (const o of listed.Contents ?? []) {
    const m = /\/(\d+)\.wav$/.exec(o.Key ?? "");
    if (m) have.add(Number(m[1]));
  }
  return { h, voice, chunks, prefix, have };
}

// Stitch: load every chunk's PCM, pull the chunks toward the episode median
// (tempo / brightness / loudness — independent Gemini requests drift, ADR-0043
// finding 9), join them with a short breath, and encode ONE continuous MP3.
async function stitchGemini(notionKey: string, p: GeminiPlan): Promise<Record<string, unknown>> {
  const keys = p.chunks.map((_, i) => `${p.prefix}${i}.wav`);
  const pcms = [];
  for (const Key of keys) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key }));
    if (!obj.Body) throw new Error(`chunk ${Key} has no body`);
    pcms.push(parseWav(Buffer.from(await obj.Body.transformToByteArray())));
  }
  const { pcms: normalized, report } = normalizeChunks(pcms, p.chunks.map((c) => c.length));
  console.log(JSON.stringify({ event: "wf_podcast_normalize", slug: p.h.slug, ...report }));
  const sr = normalized[0]!.sampleRate;
  const gap = Buffer.alloc(Math.round(sr * 0.4) * 2);
  const joined = { ...normalized[0]!, data: Buffer.concat(normalized.flatMap((n, i) => (i ? [gap, n.data] : [n.data]))) };
  const destKey = `${PREFIX_AUDIO}/${p.h.slug}.mp3`;
  await claimAudioKey(notionKey, p.h.pageId, destKey);
  const mp3 = encodeMp3(joined, GEMINI_MP3_KBPS);
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: destKey, Body: mp3, ContentType: "audio/mpeg", Metadata: { "page-id": p.h.pageId } }));
  await s3
    .send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })) } }))
    .catch(() => { /* best-effort temp cleanup */ });

  const audioUrl = `${PUBLIC_BASE}/${destKey}`;
  await patchPodcast(notionKey, p.h.pageId, {
    audioUrl: { url: audioUrl },
    podcastStatus: { status: { name: "audio-ready" } },
  });
  return {
    pageId: p.h.pageId, slug: p.h.slug, voiceId: p.h.voiceId, geminiVoice: p.voice, chunks: p.chunks.length, bytes: mp3.length,
    normalize: report.chunks.map((c) => ({ stretch: +c.stretch.toFixed(3), tilt: +c.tilt.toFixed(3), gainDb: +c.gainDb.toFixed(1) })),
    audioUrl, status: "audio-ready", done: true,
  };
}

async function advanceGemini(
  notionKey: string,
  handles: SynthHandle[],
  remainingMs: () => number,
): Promise<Record<string, unknown>[]> {
  const plans: GeminiPlan[] = [];
  for (const h of handles) plans.push(await planGemini(notionKey, h));

  let quotaExhausted = false;
  let retryAfterSec: number | undefined;
  const missing = () => plans.flatMap((p) => p.chunks.map((text, i) => ({ p, i, text })).filter((j) => !j.p.have.has(j.i)));
  let apiKey: string | undefined;

  while (!quotaExhausted && missing().length > 0 && remainingMs() > GEMINI_WAVE_RESERVE_MS) {
    apiKey ??= await geminiApiKey();
    const key = apiKey;
    let throttledSec = 0;
    await Promise.all(
      missing().slice(0, GEMINI_CONCURRENCY).map(async ({ p, i, text }) => {
        try {
          let pcm;
          for (let attempt = 0; ; attempt++) {
            pcm = await synthesizeChunk({ apiKey: key, text, voice: p.voice, model: GEMINI_MODEL, style: GEMINI_STYLE });
            try {
              assertDuration(text.length, pcmSeconds(pcm), GEMINI_RATE_BAND);
              assertNoHiss(pcm, GEMINI_HISS_LIMITS);
              break;
            } catch (guard) {
              if (attempt >= GEMINI_GUARD_RETRIES) throw guard;
              console.warn(JSON.stringify({ event: "wf_podcast_guard_retry", slug: p.h.slug, chunk: i, error: String(guard) }));
            }
          }
          // Raw PCM (as WAV) — normalisation and the single MP3 encode happen
          // at stitch time, once every chunk exists.
          await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: `${p.prefix}${i}.wav`, Body: wavFile(pcm), ContentType: "audio/wav" }));
          p.have.add(i);
        } catch (err) {
          // Daily quota: stop for today (chunks already in S3 are kept).
          // Per-minute throttle / overload: back off and try again.
          // Anything else fails loud (C-4).
          if (err instanceof GeminiTtsError && err.dailyQuota) { quotaExhausted = true; return; }
          if (err instanceof GeminiTtsError && err.retryable) { throttledSec = Math.max(throttledSec, err.retryAfterSec ?? 30); return; }
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Gemini chunk ${i + 1}/${p.chunks.length} of ${p.h.slug} failed: ${msg}`);
        }
      }),
    );
    if (throttledSec > 0) {
      const waitMs = Math.min(throttledSec, 60) * 1000;
      if (remainingMs() - waitMs <= GEMINI_WAVE_RESERVE_MS) { retryAfterSec = throttledSec; break; }
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  const results: Record<string, unknown>[] = [];
  for (const p of plans) {
    if (p.have.size >= p.chunks.length) {
      results.push(await stitchGemini(notionKey, p));
    } else {
      results.push({
        pageId: p.h.pageId, slug: p.h.slug, status: "synthesizing", done: false,
        chunksDone: p.have.size, chunksTotal: p.chunks.length,
        ...(quotaExhausted ? { quotaExhausted: true } : {}),
        ...(retryAfterSec ? { retryAfterSec } : {}),
      });
    }
  }
  return results;
}

// KICKOFF: start Polly tasks for up to BATCH_LIMIT oldest `approved` episodes
// (or a specific --slug) and return 202 immediately with the handles to poll.
// The human-approval gate is `approved`; nothing is cast until a person has
// reviewed the script and flipped script-ready→approved.
async function synthesizeKickoff(slug: string | undefined): Promise<ProxyResult> {
  if (!BUCKET) throw new Error("BUCKET_NAME env var is required");
  if (!PUBLIC_BASE) throw new Error("PODCAST_PUBLIC_BASE_URL env var is required");
  const { apiKey, databaseId } = await notionHeaders();

  const pages = await queryAll(apiKey, databaseId);
  const approved = pages
    .filter((p) => propText(p.properties?.podcastStatus).toLowerCase() === "approved")
    .sort((a, b) => (a.created_time ?? "").localeCompare(b.created_time ?? ""));

  const targets = slug
    ? approved.filter((p) => pageSlug(p) === slug)
    : approved.slice(0, BATCH_LIMIT);
  if (targets.length === 0) {
    return json(200, { skip: true, reason: slug ? `no approved page for slug ${slug}` : "no approved episode", started: [] });
  }

  const started: SynthHandle[] = [];
  for (const page of targets) started.push(await startSynthesis(page));
  // Gemini handles are advanced by direct invocation of this function (the
  // HTTP API's 30 s window is shorter than one Gemini request) — tell the
  // caller where to send them.
  const invoke = TTS_ENGINE === "gemini" ? { functionName: process.env.AWS_LAMBDA_FUNCTION_NAME ?? "" } : undefined;
  return json(202, { status: "synthesizing", pending: started.length, started, ...(invoke ? { invoke } : {}) });
}

// FINALIZE: the caller echoes the kickoff handles back; for each completed
// Polly task we flip the episode to audio-ready. done === all handles finished.
async function synthesizeFinalize(
  handles: SynthHandle[],
  opts: { direct: boolean; remainingMs: () => number },
): Promise<ProxyResult> {
  if (!BUCKET) throw new Error("BUCKET_NAME env var is required");
  if (!PUBLIC_BASE) throw new Error("PODCAST_PUBLIC_BASE_URL env var is required");
  const gemini = handles.filter((x) => x.engine === "gemini");
  if (gemini.length > 0 && !opts.direct) {
    return json(400, { error: "gemini handles are finalized by direct lambda:InvokeFunction, not the HTTP API (30 s window) — ADR-0043" });
  }
  const { apiKey } = await notionHeaders();
  const results: Record<string, unknown>[] = [];
  for (const h of handles.filter((x) => x.engine !== "gemini")) results.push(await finalizeOne(apiKey, h));
  if (gemini.length > 0) results.push(...(await advanceGemini(apiKey, gemini, opts.remainingMs)));
  const pending = results.filter((r) => !r.done).length;
  return json(200, { done: pending === 0, pending, results });
}

// ── Celeste's stage: publish audio-ready → published, then rebuild the feed ──
async function publish(): Promise<ProxyResult> {
  const { apiKey, databaseId } = await notionHeaders();
  const pages = await queryAll(apiKey, databaseId);
  const audioReady = pages
    .filter((p) => propText(p.properties?.podcastStatus).toLowerCase() === "audio-ready" && !!propText(p.properties?.audioUrl))
    .sort((a, b) => (a.created_time ?? "").localeCompare(b.created_time ?? ""))
    .slice(0, BATCH_LIMIT);

  const published: string[] = [];
  for (const p of audioReady) {
    // Citation guard before publish (ADR-0016).
    if (!propText(p.properties?.podcastSources).trim()) {
      throw new Error(`episode ${pageSlug(p)} has empty podcastSources — refusing to publish an uncited episode (ADR-0016)`);
    }
    await patchPodcast(apiKey, p.id, { podcastStatus: { status: { name: "published" } } });
    published.push(pageSlug(p));
  }

  // Always rebuild the feed so newly-published episodes appear for Spotify.
  const feed = await buildRss();
  const feedBody = JSON.parse(feed.body) as { feedUrl?: string; episodes?: number; lastPublishedAt?: string | null };
  // Backlog as read before this run's flips: the pipeline turns red on a
  // stalled queue from it (publish.mjs; backlog.ts explains why).
  const nowMs = Date.now();
  const backlog = podcastBacklog(pages, nowMs, { text: propText, slug: pageSlug });
  // The stall rule lives in stall.ts only: publish.mjs turns `stall` into its
  // exit code, and the operator notification below reads the same verdict.
  // days_since_last_publish is the time signal: the age of the newest episode
  // in the feed just rebuilt (null = unknown, which the rule treats as not
  // recent).
  const stall = podcastStallVerdict(backlog, {
    publishedCount: published.length,
    stallDays: STALL_DAYS,
    daysSinceLastPublish: daysSince(feedBody.lastPublishedAt, nowMs),
  });
  // Articles the picker passed over for a newer one (stepped-past.ts). A
  // report, not a failure: publish.mjs's exit code does not read it.
  const steppedPast = podcastSteppedPast(pages, nowMs, { text: propText, slug: pageSlug });
  const response = json(200, { published, feedUrl: feedBody.feedUrl, episodes: feedBody.episodes, backlog, stall, steppedPast });
  // Notify LAST, after the response is built: notify() never throws and is
  // bounded to NOTIFY_TIME_BUDGET_MS (3 s) per call, so it cannot change the
  // response. Both calls run together so the route stays one budget inside
  // the HTTP API's 30 s integration window.
  await Promise.all([notifyStall(stall), notifySteppedPast(steppedPast)]);
  return response;
}

/** One `warning` per UTC day while the picker keeps passing articles over
 *  (in the console's feed, not e-mailed: the queue still moves). */
async function notifySteppedPast(v: PodcastSteppedPast): Promise<void> {
  if (v.count === 0) return;
  await notify({
    severity: "warning",
    source: "podcast-sources",
    title: "Podcast articles passed over: sources need review",
    body: steppedPastMessage(v),
    dedupe_key: "podcast-stepped-past",
    agent_slug: null,
    link: null,
  });
}

/** One notification per verdict kind per UTC day (notify de-duplicates and
 *  never throws). A stall is an `error` (e-mailed); scripts waiting for the
 *  operator's approval are `info`. */
async function notifyStall(stall: PodcastStallVerdict): Promise<void> {
  if (stall.state === "stalled") {
    await notify({
      severity: "error",
      source: "podcast-stall",
      title: "Podcast queue stalled",
      body: stall.message,
      dedupe_key: "podcast-stall",
      agent_slug: null,
      link: null,
    });
  } else if (stall.state === "awaiting-approval") {
    await notify({
      severity: "info",
      source: "podcast-approval",
      title: "Podcast scripts wait for approval",
      body: stall.message,
      dedupe_key: "podcast-awaiting-approval",
      agent_slug: null,
      link: null,
    });
  }
}

// ── Story 6: build RSS ───────────────────────────────────────────────────────

// An episode's pubDate is fixed the first time it enters the feed, and the
// feed already on S3 is where that date is kept. Every rebuild reads the
// previous feed.xml and gives each GUID the pubDate it already has there. A
// GUID that is new to the feed gets the rebuild time, so it goes to the top of
// the feed.
//
// Two dates were tried and rejected:
//  - The source article's `PublishedAt`. podcast-script casts the back
//    catalogue oldest-first, so a new episode was dated days back and landed
//    mid-feed. The feed's newest date stayed at 2026-11-03 while new audio
//    kept shipping.
//  - The MP3's S3 LastModified. It changes whenever the key is rewritten
//    (re-finalize, a Gemini re-stitch, the collided-audio restore). 89 live
//    enclosures share 2026-09-27 for this reason.
//
// If no previous feed exists (first build), pubDate falls back to
// PublishedAt → created_time, the original rule.
//
// Because the previous feed is the only copy of these dates, a rebuild that
// would stamp more than MAX_NEW_PER_REBUILD episodes as new fails loud
// instead (C-4). That covers a prior feed that is empty or unparseable while
// episodes are ready, which would otherwise re-date the whole back catalogue
// to one instant. A deliberate bulk add is allowed by raising the
// PODCAST_MAX_NEW_PER_REBUILD Lambda env var for that run.
const MAX_NEW_PER_REBUILD = envInt("PODCAST_MAX_NEW_PER_REBUILD", BATCH_LIMIT * 2, 0);

// Inverse of rss.ts xmlEscape, so a GUID read back matches the raw GUID.
function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export type FeedPubDates = { dates: Map<string, string>; unparsable: number };

export function parseFeedPubDates(xml: string): FeedPubDates {
  const dates = new Map<string, string>();
  let unparsable = 0;
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const guidRaw = /<guid[^>]*>([^<]*)<\/guid>/.exec(m[1]!)?.[1]?.trim();
    const raw = /<pubDate>([^<]*)<\/pubDate>/.exec(m[1]!)?.[1]?.trim();
    if (!guidRaw) { unparsable++; continue; }
    const t = raw ? new Date(raw) : new Date(NaN);
    if (Number.isNaN(t.getTime())) { unparsable++; continue; }
    dates.set(xmlUnescape(guidRaw), t.toISOString());
  }
  return { dates, unparsable };
}

// Return null when there is no feed yet. Throw on any other failure (C-4):
// silently losing the previous dates would re-date the whole feed.
async function previousFeedPubDates(): Promise<FeedPubDates | null> {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: FEED_KEY, MaxKeys: 10 }));
  if (!(listed.Contents ?? []).some((o) => o.Key === FEED_KEY)) return null;
  const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: FEED_KEY }));
  if (!obj.Body) throw new Error(`${FEED_KEY} exists but has no body — refusing to rebuild without its episode dates`);
  return parseFeedPubDates(await obj.Body.transformToString());
}

async function buildRss(): Promise<ProxyResult> {
  if (!BUCKET) throw new Error("BUCKET_NAME env var is required");
  if (!PUBLIC_BASE) throw new Error("PODCAST_PUBLIC_BASE_URL env var is required");
  const { apiKey, databaseId } = await notionHeaders();

  const pages = await queryAll(apiKey, databaseId);
  const ready = pages.filter((p) => {
    const status = propText(p.properties?.podcastStatus).toLowerCase();
    const audioUrl = propText(p.properties?.audioUrl);
    return (status === "audio-ready" || status === "published") && !!audioUrl;
  });

  const prior = await previousFeedPubDates();
  const previous = prior?.dates ?? null;
  const legacyDate = (p: NotionPage) => (propText(p.properties?.PublishedAt) || (p.created_time ?? "")).slice(0, 10);
  const guidOf = (p: NotionPage) => episodeGuid(propText(p.properties?.audioUrl), pageSlug(p));

  // GUIDs new to the feed share this rebuild's instant, spaced one second
  // apart in source-article order (oldest first). That keeps their order
  // deterministic and visible at RFC-822's one-second resolution.
  const newcomers = previous
    ? ready.filter((p) => !previous.has(guidOf(p)))
        .sort((a, b) => legacyDate(a).localeCompare(legacyDate(b)) || guidOf(a).localeCompare(guidOf(b)))
    : [];
  if (newcomers.length > MAX_NEW_PER_REBUILD) {
    throw new Error(
      `${newcomers.length} episodes are new to ${FEED_KEY} (prior feed: ${previous!.size} dated items, ${prior!.unparsable} unparsable; limit ${MAX_NEW_PER_REBUILD}) — ` +
      `refusing to re-date them all to this rebuild. If the prior feed is intact and this is a deliberate bulk add, raise PODCAST_MAX_NEW_PER_REBUILD for one run.`,
    );
  }
  const rebuiltMs = Date.now();
  const stamped = new Map(newcomers.map((p, i) => [guidOf(p), new Date(rebuiltMs - (newcomers.length - 1 - i) * 1000).toISOString()]));
  const kept = previous ? ready.length - newcomers.length : 0;

  const datedFor = (guid: string, p: NotionPage): string =>
    previous?.get(guid) ?? stamped.get(guid) ?? legacyDate(p);

  const episodes: PodcastEpisode[] = [];
  for (const p of ready) {
    const citations = propText(p.properties?.podcastSources).trim();
    // Citation guard at the feed boundary too (defense in depth — ADR-0016):
    // never publish an item with empty show-note citations.
    if (!citations) {
      throw new Error(`episode ${pageSlug(p)} has empty podcastSources — refusing to build a feed with an uncited episode (ADR-0016)`);
    }
    const audioUrl = propText(p.properties?.audioUrl);
    let byteLength = 0;
    try {
      const key = audioUrl.startsWith(PUBLIC_BASE) ? audioUrl.slice(PUBLIC_BASE.length + 1) : `${PREFIX_AUDIO}/${pageSlug(p)}.mp3`;
      const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
      byteLength = head.ContentLength ?? 0;
    } catch { /* length is optional in the enclosure; 0 is tolerated by readers */ }
    // Celeste's stage: an optional `podcastShowNotes` framing leads the
    // <description>; the mandatory citations always follow it.
    const showNotes = propText(p.properties?.podcastShowNotes).trim();
    episodes.push({
      slug: episodeGuid(audioUrl, pageSlug(p)),
      title: propText(p.properties?.Title) || pageSlug(p),
      description: showNotes ? `${showNotes}\n\n${citations}` : citations,
      audioUrl,
      // See previousFeedPubDates: keep the date already in the feed, else stamp
      // the rebuild time; with no prior feed, fall back to PublishedAt →
      // created_time.
      pubDate: datedFor(episodeGuid(audioUrl, pageSlug(p)), p),
      byteLength,
    });
  }
  // Sort on the parsed instant, not the string: a bare "YYYY-MM-DD" renders
  // as 09:00Z (toRfc822) and must order with the full timestamps on that day.
  const epoch = (d: string) => {
    const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T09:00:00Z` : d);
    return Number.isNaN(t) ? 0 : t;
  };
  episodes.sort((a, b) => epoch(b.pubDate) - epoch(a.pubDate));
  console.log(JSON.stringify({
    event: "wf_podcast_rss_dates",
    priorFeed: !!previous,
    kept,
    added: newcomers.length,
    fallback: previous ? 0 : episodes.length,
    priorUnparsable: prior?.unparsable ?? 0,
  }));

  const feedSelfUrl = `${PUBLIC_BASE}/${FEED_KEY}`;
  const xml = buildPodcastRss(
    {
      title: "AI Native Article — Podcast",
      link: SITE_BASE,
      description:
        "AI をはじめとするテクノロジーが、働き方や人材（HR）、経済・財務・金融、産業、そして人々のくらしにもたらす変化（シフト）を読み解くポッドキャストです。" +
        "技術そのものの解説ではなく、複数の記事やニュースを横断して見えてくる分析・示唆を、一話完結のナレーションでお届けします（出典明記）。" +
        "音声はすべて音声合成によって生成されており、聞き間違いや不自然な読み上げが含まれる場合があります。" +
        "AI Native Article (https://kohuehara.xyz/ai-native-article).",
      language: "ja",
      author: "Cognitive Guild / https://kohuehara.xyz/ai-native-article",
      feedSelfUrl,
      imageUrl: COVER_URL || undefined,
      category: CATEGORY,
      explicit: false,
      ownerName: OWNER_NAME,
      ownerEmail: OWNER_EMAIL || undefined,
      type: "episodic",
    },
    episodes,
  );

  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: FEED_KEY,
    Body: xml,
    ContentType: "application/rss+xml; charset=utf-8",
    // feed.xml is overwritten in place on every publish/rebuild, so a long
    // CloudFront TTL makes new episodes invisible at the edge until the cache
    // expires (the S3 object updates, the edge keeps serving the stale feed).
    // A short max-age bounds that staleness to ~5 min without a CloudFront
    // invalidation (no extra IAM / per-invalidation cost). The MP3s don't need
    // this — each episode is a fresh, immutable key, so it's never a stale hit.
    CacheControl: "max-age=300",
  }));

  // The newest pubDate is the last publish time (a pubDate is fixed when the
  // episode first enters the feed); publish() feeds its age to the stall rule.
  // null when the feed has no episode or the newest date does not parse.
  const newestMs = episodes.length > 0 ? epoch(episodes[0]!.pubDate) : 0;
  const lastPublishedAt = newestMs > 0 ? new Date(newestMs).toISOString() : null;
  return json(200, { feedUrl: feedSelfUrl, episodes: episodes.length, lastPublishedAt });
}

// ── Router ───────────────────────────────────────────────────────────────────
// Direct lambda:InvokeFunction payload used by synthesize.mjs for Gemini
// handles (ADR-0043). IAM on the invoke is the auth, as on the HTTP API.
interface DirectFinalizeEvent {
  source: "wf-podcast-direct";
  finalize: SynthHandle[];
}

export async function handler(
  event: ProxyEventV2 | DirectFinalizeEvent,
  context?: { getRemainingTimeInMillis?: () => number },
): Promise<ProxyResult> {
  const remainingMs = () => context?.getRemainingTimeInMillis?.() ?? 0;
  if ("source" in event && event.source === "wf-podcast-direct") {
    try {
      if (!Array.isArray(event.finalize)) return json(400, { error: "finalize[] required" });
      return await synthesizeFinalize(event.finalize, { direct: true, remainingMs });
    } catch (err) {
      console.error(JSON.stringify({ event: "wf_podcast_error", path: "direct:finalize", error: String(err) }));
      return json(500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const http = event as ProxyEventV2;
  const path = http.rawPath ?? http.requestContext?.http?.path ?? "";
  let body: Record<string, unknown> = {};
  if (http.body) {
    try {
      const raw = http.isBase64Encoded ? Buffer.from(http.body, "base64").toString("utf8") : http.body;
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return json(400, { error: "invalid JSON body" });
    }
  }

  try {
    if (path.endsWith("/podcast/synthesize")) {
      if (Array.isArray(body.finalize)) {
        return await synthesizeFinalize(body.finalize as SynthHandle[], { direct: false, remainingMs });
      }
      return await synthesizeKickoff(typeof body.slug === "string" ? body.slug : undefined);
    }
    if (path.endsWith("/podcast/publish")) {
      return await publish();
    }
    if (path.endsWith("/podcast/rss")) {
      return await buildRss();
    }
    return json(404, { error: `unknown route ${path}` });
  } catch (err) {
    // Fail loud (C-4) — surface the error and let the alarm fire.
    console.error(JSON.stringify({ event: "wf_podcast_error", path, error: String(err) }));
    return json(500, { error: err instanceof Error ? err.message : String(err) });
  }
}
