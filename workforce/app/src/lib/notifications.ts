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

/** Default per-request ceiling. A hung API must end in an error state, not
 *  an endless skeleton or a badge that never resolves. */
export const NOTIFICATIONS_TIMEOUT_MS = 20_000;

/** What went wrong, so the UI can pick the right recovery:
 *  - `unconfigured` — this build cannot reach the routes at all
 *  - `auth`         — the operator session expired (offer sign-in)
 *  - `gone`         — the handler's own 404 `not_found` on a row (TTL expiry)
 *  - `http`         — any other non-2xx
 *  - `contract`     — a 2xx whose body is off-contract
 *  - `timeout` / `network` — no usable response */
export type NotificationsErrorKind = 'unconfigured' | 'auth' | 'gone' | 'http' | 'contract' | 'timeout' | 'network';

export class NotificationsError extends Error {
  readonly kind: NotificationsErrorKind;
  readonly status?: number;
  constructor(kind: NotificationsErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'NotificationsError';
    this.kind = kind;
    this.status = status;
  }
}

export function isAuthError(err: unknown): boolean {
  return err instanceof NotificationsError && err.kind === 'auth';
}

function assertEnabled(): void {
  if (!notificationsEnabled()) throw new NotificationsError('unconfigured', NOT_CONFIGURED_MESSAGE);
}

/** The SigV4 broker's "no / expired Cognito session" failures: lib/sigv4
 *  throws its own message when the ID token is missing or expired, and the
 *  Cognito Identity SDK throws NotAuthorizedException for a stale token. */
function isSessionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'NotAuthorizedException' ||
    /session missing or expired|token (?:is )?expired|invalid login token/i.test(err.message)
  );
}

type ErrorBody = { error?: string; detail?: string; message?: string; Message?: string; routeKey?: string };

/** An API-side 403 for stale SigV4 credentials (the temp creds outlived the
 *  session): API Gateway says the security token / signature has expired. */
function isExpiredCredentialBody(body: ErrorBody): boolean {
  const text = `${body.message ?? ''} ${body.Message ?? ''} ${body.detail ?? ''}`;
  return /security token included in the request is expired|signature (?:has )?expired|token (?:has |is )?expired/i.test(text);
}

async function readErrorBody(res: Response): Promise<ErrorBody> {
  try {
    const data = (await res.json()) as unknown;
    return data && typeof data === 'object' ? (data as ErrorBody) : {};
  } catch {
    return {};
  }
}

async function exchange(
  path: string,
  method: 'GET' | 'POST',
  what: string,
  signal: AbortSignal,
): Promise<unknown> {
  const route = path.split('?')[0];
  let res: Response;
  try {
    // aws4fetch copies `init` (signal included) onto every signed Request,
    // so the abort reaches the in-flight fetch and its 5xx retry loop.
    res = await signedFetch(`${WORKFORCE_AGENTS_API_BASE}${path}`, { method, signal });
  } catch (err) {
    if (err instanceof NotificationsError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (isSessionFailure(err)) {
      throw new NotificationsError('auth', `Your operator session has expired — sign in again. (${msg})`);
    }
    throw new NotificationsError('network', `${what} failed: ${msg}`);
  }
  if (!res.ok) {
    const body = await readErrorBody(res);
    const detail = [body.error, body.detail ?? body.message ?? body.Message].filter(Boolean).join(' · ');
    if (res.status === 403 && isExpiredCredentialBody(body)) {
      throw new NotificationsError('auth', `Your operator session has expired — sign in again. (${what} → 403 · ${detail})`, 403);
    }
    // The handler answers an unknown ROW with {"error":"not_found"}. Its
    // catch-all for an unknown ROUTE says not_found too but names the
    // `routeKey`; API Gateway's own miss is {"message":"Not Found"}. Only
    // the first is an expired row; a 404 on the list read is always a
    // missing route.
    const isList = method === 'GET' && route === '/notifications';
    const rowGone = res.status === 404 && body.error === 'not_found' && body.routeKey === undefined && !isList;
    const hint = res.status === 404 && !rowGone ? ' · the notifications route is not deployed on this API' : '';
    const message = `${what} → ${res.status}${hint}${detail ? ` · ${detail}` : ''}`;
    throw new NotificationsError(rowGone ? 'gone' : 'http', message, res.status);
  }
  try {
    return await res.json();
  } catch (err) {
    if (signal.aborted) throw err; // the deadline wins; reported by `call`
    throw new NotificationsError('contract', `${what} returned a non-JSON body`);
  }
}

/** One request with a hard deadline covering the credential exchange, the
 *  fetch (and its retries) AND the body read. On expiry the request is
 *  aborted and the call rejects with kind `timeout`. */
async function call(
  path: string,
  method: 'GET' | 'POST',
  timeoutMs: number = NOTIFICATIONS_TIMEOUT_MS,
): Promise<unknown> {
  assertEnabled();
  const what = `agents-api ${method} ${path.split('?')[0]}`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new NotificationsError('timeout', `${what} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
  });
  const work = exchange(path, method, what, controller.signal);
  work.catch(() => {}); // a late rejection after the deadline is expected
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Errors after which the server-side effect of a write is unknown: it may
 *  or may not have been applied. The page reloads instead of assuming. */
export function outcomeUnknown(err: unknown): boolean {
  if (!(err instanceof NotificationsError)) return true;
  return (
    err.kind === 'timeout' ||
    err.kind === 'network' ||
    err.kind === 'contract' ||
    (err.kind === 'http' && (err.status ?? 0) >= 500)
  );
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
  if (!ok) throw new NotificationsError('contract', `notifications response row ${index} does not match the contract`);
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
    throw new NotificationsError('contract', 'notifications response has no `notifications` array');
  }
  if (typeof d.unread !== 'number' || !Number.isFinite(d.unread) || d.unread < 0) {
    throw new NotificationsError('contract', 'notifications response has no valid `unread` count');
  }
  const next = d.next_cursor ?? null;
  if (next !== null && typeof next !== 'string') {
    throw new NotificationsError('contract', 'notifications response has an invalid `next_cursor`');
  }
  return {
    notifications: d.notifications.map(parseNotification),
    unread: d.unread,
    next_cursor: next === '' ? null : next,
  };
}

/** One page of notifications, newest first. */
export async function fetchNotifications(
  opts: { limit?: number; cursor?: string | null; timeoutMs?: number } = {},
): Promise<NotificationsPage> {
  const qs = new URLSearchParams({ limit: String(clampLimit(opts.limit ?? NOTIFICATIONS_LIMIT_DEFAULT)) });
  if (opts.cursor) qs.set('cursor', opts.cursor);
  return parseNotificationsPage(await call(`/notifications?${qs.toString()}`, 'GET', opts.timeoutMs));
}

/** Just the unread count — the cheapest read the contract offers (limit=1). */
export async function fetchUnreadCount(opts: { timeoutMs?: number } = {}): Promise<number> {
  return (await fetchNotifications({ limit: 1, timeoutMs: opts.timeoutMs })).unread;
}

export async function markNotificationRead(id: string): Promise<{ id: string; read_at: string }> {
  const d = (await call(`/notifications/${encodeURIComponent(id)}/read`, 'POST')) as {
    id?: unknown;
    read_at?: unknown;
  };
  if (typeof d?.read_at !== 'string') throw new NotificationsError('contract', 'mark-read response has no `read_at`');
  return { id: typeof d.id === 'string' ? d.id : id, read_at: d.read_at };
}

export async function markAllNotificationsRead(): Promise<number> {
  const d = (await call('/notifications/read-all', 'POST')) as { marked?: unknown };
  if (typeof d?.marked !== 'number' || !Number.isFinite(d.marked) || d.marked < 0) throw new NotificationsError('contract', 'read-all response has no `marked` count');
  return d.marked;
}

// ── Cross-component signal + bell cache ─────────────────────────────────
//
// The bell lives in GlobalNav, the list on the page. The backend's `unread`
// is an eventually consistent index count, so right after a mark-read a
// fresh GET can still report the old number. The page therefore publishes
// the count it KNOWS in the change event, and the bell adopts it instead of
// re-reading. GlobalNav remounts on every page (WorkforceLayout is per
// page), so the last good count is cached here at module scope.

export const NOTIFICATIONS_CHANGED_EVENT = 'wf:notifications-changed';

/** What the bell shows: a count (badge hidden at 0), a degraded marker
 *  when the count could not be read, or nothing when this build cannot
 *  reach the routes at all. */
export type UnreadState =
  | { kind: 'count'; count: number }
  | { kind: 'unavailable'; message: string }
  | { kind: 'off' };

/** A successful read is reused for this long across navigations. Failures
 *  are never cached — the next navigation retries. */
export const UNREAD_CACHE_MS = 30_000;
/** The bell's own request ceiling — shorter than the page's. */
export const UNREAD_TIMEOUT_MS = 10_000;

let unreadCache: { at: number; state: UnreadState } | null = null;
/** Bumped by every announce. A read that started before the latest
 *  announce is stale by construction and is dropped (cache included). */
let announceEpoch = 0;

export function cachedUnread(now: number = Date.now()): UnreadState | null {
  return unreadCache && now - unreadCache.at < UNREAD_CACHE_MS ? unreadCache.state : null;
}

export function resetUnreadCache(): void {
  unreadCache = null;
  announceEpoch = 0;
}

/**
 * Read the bell state from the API (no cache lookup). Resolves `null` when
 * the result is superseded — the page announced a count while this read
 * was in flight — so the caller keeps the announced value. A success is
 * cached; a failure CLEARS the cache, so a later navigation cannot bring an
 * old number back in place of the degraded marker.
 */
export async function loadUnreadState(): Promise<UnreadState | null> {
  if (!notificationsEnabled()) return { kind: 'off' };
  const epoch = announceEpoch;
  try {
    const count = await fetchUnreadCount({ timeoutMs: UNREAD_TIMEOUT_MS });
    if (epoch !== announceEpoch) return null;
    const state: UnreadState = { kind: 'count', count };
    unreadCache = { at: Date.now(), state };
    return state;
  } catch (err) {
    if (epoch !== announceEpoch) return null;
    unreadCache = null;
    return { kind: 'unavailable', message: err instanceof Error ? err.message : String(err) };
  }
}

/** The page tells the bell the unread count it now knows. */
export function announceNotificationsChanged(unread: number): void {
  const count = Math.max(0, Math.trunc(unread));
  announceEpoch += 1;
  unreadCache = { at: Date.now(), state: { kind: 'count', count } };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<{ unread: number }>(NOTIFICATIONS_CHANGED_EVENT, { detail: { unread: count } }),
    );
  }
}

/** Screen-reader / label phrase for a bell state ('' = nothing to say). */
export function unreadPhrase(state: UnreadState | null): string {
  if (state?.kind === 'unavailable') return 'unread count unavailable';
  if (state?.kind === 'count') {
    const b = formatUnreadBadge(state.count);
    return b ? `${b} unread ${state.count === 1 ? 'notification' : 'notifications'}` : '';
  }
  return '';
}

/** Accessible name of the phone menu button for a bell state. */
export function menuButtonLabel(state: UnreadState | null): string {
  const phrase = unreadPhrase(state);
  return phrase ? `Open menu, ${phrase}` : 'Open menu';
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

/** Remove one row locally (a TTL-expired notification the API no longer has). */
export function withoutNotification(list: ReadonlyArray<WorkforceNotification>, id: string): WorkforceNotification[] {
  return list.filter((n) => n.id !== id);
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

// ── Page state (pure reducer) ───────────────────────────────────────────
//
// Every async result on /notifications is applied through this reducer,
// tagged with the generation (one per full load) it started under. A
// result from an older generation is dropped, and nothing but `loaded` /
// `loadFailed` can act while a load is in flight — so a late mark-read can
// neither turn a reloading list into a false "No notifications" nor
// decrement a freshly loaded server count, and a late load-more can't
// resurrect rows or read-states from before a reload.
//
// Unread bookkeeping: the server's `unread` (an eventually consistent
// count over ALL rows, loaded or not) is adopted once per full load; after
// that the page adjusts it only for its own confirmed actions. Load-more
// never touches it: the rows it brings in were already in that count, and
// its own `unread` may lag behind this page's mark-reads.

export interface InboxState {
  gen: number;
  status: 'loading' | 'ready' | 'error';
  /** Empty unless `status === 'ready'`. */
  items: WorkforceNotification[];
  unread: number;
  cursor: string | null;
  error: unknown;
}

export type InboxAction =
  | { type: 'load'; gen: number }
  /** `unreadOverride` — the count to use instead of the server's (after a
   *  confirmed read-all the index may still report the old number). */
  | { type: 'loaded'; gen: number; page: NotificationsPage; unreadOverride?: number }
  | { type: 'loadFailed'; gen: number; error: unknown }
  | { type: 'more'; gen: number; page: NotificationsPage }
  | { type: 'read'; gen: number; id: string; readAt: string }
  | { type: 'gone'; gen: number; id: string }
  | { type: 'allRead'; gen: number; readAt: string };

export const INBOX_INITIAL: InboxState = { gen: 0, status: 'loading', items: [], unread: 0, cursor: null, error: null };

export function countUnread(list: ReadonlyArray<WorkforceNotification>): number {
  return list.filter((n) => n.read_at === null).length;
}

export function inboxReducer(state: InboxState, action: InboxAction): InboxState {
  if (action.type === 'load') {
    return { gen: action.gen, status: 'loading', items: [], unread: state.unread, cursor: null, error: null };
  }
  if (action.gen !== state.gen) return state;
  switch (action.type) {
    case 'loaded':
      if (state.status !== 'loading') return state;
      return {
        ...state,
        status: 'ready',
        items: action.page.notifications,
        unread: Math.max(0, action.unreadOverride ?? action.page.unread),
        cursor: action.page.next_cursor,
        error: null,
      };
    case 'loadFailed':
      if (state.status !== 'loading') return state;
      return { ...state, status: 'error', items: [], cursor: null, error: action.error };
    default:
      break;
  }
  if (state.status !== 'ready') return state;
  switch (action.type) {
    case 'more':
      return { ...state, items: appendPage(state.items, action.page.notifications), cursor: action.page.next_cursor };
    case 'read': {
      const row = state.items.find((n) => n.id === action.id);
      if (!row || row.read_at !== null) return state; // idempotent: never decrement twice
      return { ...state, items: withRead(state.items, action.id, action.readAt), unread: Math.max(0, state.unread - 1) };
    }
    case 'gone': {
      const row = state.items.find((n) => n.id === action.id);
      if (!row) return state;
      return {
        ...state,
        items: withoutNotification(state.items, action.id),
        unread: row.read_at === null ? Math.max(0, state.unread - 1) : state.unread,
      };
    }
    case 'allRead':
      return { ...state, items: withAllRead(state.items, action.readAt), unread: 0 };
    default:
      return state;
  }
}
