// Notifications — the operator's failure / attention inbox (console client).
//
// Wire contract (agents-api, same base as every other console call):
//
//   GET  /notifications?limit=1..100&cursor=…  → { notifications[], unread, next_cursor }
//   POST /notifications/{id}/read             → { id, read_at }
//   POST /notifications/read-all              → { marked }
//
// Notifications carry operational failure detail (a cadence run that threw,
// a stalled podcast queue), so every call — reads included — goes through
// `signedFetch` (lib/sigv4.ts), the operator SigV4 path the console's other
// AWS_IAM calls use. There is no mock fallback: when the live API or the
// SigV4 broker is not configured these functions THROW rather than return
// an empty inbox, and a malformed body throws too. An empty list on this
// page must only ever mean "the API said there is nothing" (C-4 / W-4).
//
// The pure helpers at the bottom (badge text, relative time, filtering,
// local read-state updates, link classification) are what the page and the
// GlobalNav bell derive their state from; lib/notifications.test.ts pins
// them.

import { WORKFORCE_AGENTS_API_BASE } from '../config/api';
import { SIGV4_IS_CONFIGURED } from '../config/auth';
import { signedFetch } from './sigv4';

// ── Wire types ──────────────────────────────────────────────────────────

export type NotificationSeverity = 'error' | 'warning' | 'info';

export const SEVERITIES: readonly NotificationSeverity[] = ['error', 'warning', 'info'];

export interface WorkforceNotification {
  id: string;
  created_at: string;
  severity: NotificationSeverity;
  /** Emitting subsystem, e.g. `orchestrator`, `wf-podcast`. */
  source: string;
  title: string;
  body: string;
  agent_slug: string | null;
  link: string | null;
  read_at: string | null;
}

export interface NotificationsPage {
  notifications: WorkforceNotification[];
  unread: number;
  next_cursor: string | null;
}

/** The API's page-size bounds. */
export const NOTIFICATIONS_LIMIT_MIN = 1;
export const NOTIFICATIONS_LIMIT_MAX = 100;
export const NOTIFICATIONS_LIMIT_DEFAULT = 50;

// ── Wire calls ──────────────────────────────────────────────────────────

/** True when the notification routes are reachable from this build: a live
 *  agents-api base AND the operator SigV4 broker. */
export function notificationsEnabled(): boolean {
  // Same predicate as agents.ts `apiConfigured()`, inlined so this module
  // (imported by GlobalNav on every console page) doesn't couple to the
  // roster module.
  return WORKFORCE_AGENTS_API_BASE.length > 0 && SIGV4_IS_CONFIGURED;
}

export const NOT_CONFIGURED_MESSAGE =
  'This build has no live agents-api base or no operator SigV4 login configured, so notifications cannot be read.';

function assertEnabled(): void {
  if (!notificationsEnabled()) throw new Error(NOT_CONFIGURED_MESSAGE);
}

async function errorSuffix(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string; detail?: string; message?: string };
    const detail = [data.error, data.detail ?? data.message].filter(Boolean).join(' · ');
    return detail ? ` · ${detail}` : '';
  } catch {
    return '';
  }
}

async function call(path: string, method: 'GET' | 'POST'): Promise<unknown> {
  assertEnabled();
  const res = await signedFetch(`${WORKFORCE_AGENTS_API_BASE}${path}`, { method });
  if (!res.ok) {
    const hint = res.status === 404 ? ' · the notifications route is not deployed on this API' : '';
    throw new Error(`agents-api ${method} ${path.split('?')[0]} → ${res.status}${hint}${await errorSuffix(res)}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`agents-api ${method} ${path.split('?')[0]} returned a non-JSON body`);
  }
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return NOTIFICATIONS_LIMIT_DEFAULT;
  return Math.min(NOTIFICATIONS_LIMIT_MAX, Math.max(NOTIFICATIONS_LIMIT_MIN, Math.trunc(limit)));
}

function isSeverity(v: unknown): v is NotificationSeverity {
  return v === 'error' || v === 'warning' || v === 'info';
}

function nullableString(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

/** Validate one row. A row that does not match the contract makes the whole
 *  page fail loudly rather than render half a notification. */
function parseNotification(raw: unknown, index: number): WorkforceNotification {
  const r = raw as Record<string, unknown> | null;
  const ok =
    r !== null &&
    typeof r === 'object' &&
    typeof r.id === 'string' &&
    typeof r.created_at === 'string' &&
    isSeverity(r.severity) &&
    typeof r.source === 'string' &&
    typeof r.title === 'string' &&
    typeof r.body === 'string' &&
    nullableString(r.agent_slug ?? null) &&
    nullableString(r.link ?? null) &&
    nullableString(r.read_at ?? null);
  if (!ok) throw new Error(`notifications response row ${index} does not match the contract`);
  return {
    id: r.id as string,
    created_at: r.created_at as string,
    severity: r.severity as NotificationSeverity,
    source: r.source as string,
    title: r.title as string,
    body: r.body as string,
    agent_slug: (r.agent_slug as string | null | undefined) ?? null,
    link: (r.link as string | null | undefined) ?? null,
    read_at: (r.read_at as string | null | undefined) ?? null,
  };
}

/** Parse a `GET /notifications` body; throws on anything off-contract. */
export function parseNotificationsPage(raw: unknown): NotificationsPage {
  const d = raw as Record<string, unknown> | null;
  if (d === null || typeof d !== 'object' || !Array.isArray(d.notifications)) {
    throw new Error('notifications response has no `notifications` array');
  }
  if (typeof d.unread !== 'number' || !Number.isFinite(d.unread) || d.unread < 0) {
    throw new Error('notifications response has no valid `unread` count');
  }
  const next = d.next_cursor ?? null;
  if (next !== null && typeof next !== 'string') {
    throw new Error('notifications response has an invalid `next_cursor`');
  }
  return {
    notifications: d.notifications.map(parseNotification),
    unread: d.unread,
    next_cursor: next === '' ? null : next,
  };
}

/** One page of notifications, newest first. */
export async function fetchNotifications(
  opts: { limit?: number; cursor?: string | null } = {},
): Promise<NotificationsPage> {
  const qs = new URLSearchParams({ limit: String(clampLimit(opts.limit ?? NOTIFICATIONS_LIMIT_DEFAULT)) });
  if (opts.cursor) qs.set('cursor', opts.cursor);
  return parseNotificationsPage(await call(`/notifications?${qs.toString()}`, 'GET'));
}

/** Just the unread count — the cheapest read the contract offers (limit=1). */
export async function fetchUnreadCount(): Promise<number> {
  return (await fetchNotifications({ limit: 1 })).unread;
}

export async function markNotificationRead(id: string): Promise<{ id: string; read_at: string }> {
  const d = (await call(`/notifications/${encodeURIComponent(id)}/read`, 'POST')) as {
    id?: unknown;
    read_at?: unknown;
  };
  if (typeof d?.read_at !== 'string') throw new Error('mark-read response has no `read_at`');
  return { id: typeof d.id === 'string' ? d.id : id, read_at: d.read_at };
}

export async function markAllNotificationsRead(): Promise<number> {
  const d = (await call('/notifications/read-all', 'POST')) as { marked?: unknown };
  if (typeof d?.marked !== 'number') throw new Error('read-all response has no `marked` count');
  return d.marked;
}

// ── Cross-component signal ──────────────────────────────────────────────
//
// The bell lives in GlobalNav, the list on the page; after a mark-read the
// page announces the change and the bell re-reads the real count.

export const NOTIFICATIONS_CHANGED_EVENT = 'wf:notifications-changed';

export function announceNotificationsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));
}

// ── Pure helpers ────────────────────────────────────────────────────────

/** Bell badge text: hidden (null) at 0 or on a nonsense count, capped at 99+. */
export function formatUnreadBadge(count: number | null | undefined): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? '99+' : String(Math.trunc(count));
}

/** "just now", "5m ago", "3h ago", "2d ago", then a date. Empty for an
 *  unparseable timestamp (the absolute time renders its own fallback). */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.round((now - t) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export type SeverityFilter = 'all' | NotificationSeverity;

export function filterNotifications(
  list: ReadonlyArray<WorkforceNotification>,
  f: { severity: SeverityFilter; unreadOnly: boolean },
): WorkforceNotification[] {
  return list.filter(
    (n) => (f.severity === 'all' || n.severity === f.severity) && (!f.unreadOnly || n.read_at === null),
  );
}

/** Append a later page, dropping ids already on screen. */
export function appendPage(
  prev: ReadonlyArray<WorkforceNotification>,
  next: ReadonlyArray<WorkforceNotification>,
): WorkforceNotification[] {
  const seen = new Set(prev.map((n) => n.id));
  return [...prev, ...next.filter((n) => !seen.has(n.id))];
}

/** Mark one row read locally (after the POST succeeded). */
export function withRead(
  list: ReadonlyArray<WorkforceNotification>,
  id: string,
  readAt: string,
): WorkforceNotification[] {
  return list.map((n) => (n.id === id && n.read_at === null ? { ...n, read_at: readAt } : n));
}

/** Mark every loaded row read locally (after read-all succeeded). */
export function withAllRead(list: ReadonlyArray<WorkforceNotification>, readAt: string): WorkforceNotification[] {
  return list.map((n) => (n.read_at === null ? { ...n, read_at: readAt } : n));
}

/** How a notification's `link` may be rendered. Only in-app paths and
 *  http(s) URLs become links — anything else (javascript:, data:, junk) is
 *  shown as inert text. */
export type LinkKind = { kind: 'internal'; to: string } | { kind: 'external'; href: string } | { kind: 'text'; text: string };

export function classifyLink(link: string): LinkKind {
  const v = link.trim();
  if (v.startsWith('/') && !v.startsWith('//')) return { kind: 'internal', to: v };
  try {
    const u = new URL(v);
    if (u.protocol === 'https:' || u.protocol === 'http:') return { kind: 'external', href: u.toString() };
  } catch {
    /* not a URL */
  }
  return { kind: 'text', text: v };
}
