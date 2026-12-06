// Unit tests for lib/notifications — the wire calls (all SigV4, all
// fail-loud) and the pure helpers the page and the GlobalNav bell derive
// their state from.
//
// sigv4 is mocked wholesale so these never touch AWS or read Cognito env.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/sigv4', () => ({
  signedFetch: vi.fn(),
}));
const env = vi.hoisted(() => ({ base: 'https://agents.example/api' }));
vi.mock('../config/api', () => ({
  get WORKFORCE_AGENTS_API_BASE() {
    return env.base;
  },
}));
vi.mock('../config/auth', () => ({
  SIGV4_IS_CONFIGURED: true,
}));

import { signedFetch } from '../lib/sigv4';
import {
  NOT_CONFIGURED_MESSAGE,
  NOTIFICATIONS_CHANGED_EVENT,
  NotificationsError,
  UNREAD_CACHE_MS,
  announceNotificationsChanged,
  cachedUnread,
  loadUnreadState,
  resetUnreadCache,
  INBOX_INITIAL,
  inboxReducer,
  menuButtonLabel,
  outcomeUnknown,
  unreadPhrase,
  type InboxState,
  appendPage,
  classifyLink,
  fetchNotifications,
  fetchUnreadCount,
  filterNotifications,
  formatUnreadBadge,
  markAllNotificationsRead,
  markNotificationRead,
  parseNotificationsPage,
  relativeTime,
  withAllRead,
  withRead,
  withoutNotification,
  type WorkforceNotification,
} from './notifications';

const mockedSignedFetch = vi.mocked(signedFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function n(over: Partial<WorkforceNotification> = {}): WorkforceNotification {
  return {
    id: 'n1',
    created_at: '2026-12-05T10:00:00Z',
    severity: 'error',
    source: 'orchestrator',
    title: 'article-level2 run threw',
    body: 'W-1 exit 2: body cut off mid-sentence',
    agent_slug: 'ren',
    link: null,
    read_at: null,
    ...over,
  };
}

beforeEach(() => {
  mockedSignedFetch.mockReset();
  resetUnreadCache();
  env.base = 'https://agents.example/api';
});

describe('fetchNotifications', () => {
  it('GETs /notifications signed, with limit and cursor', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ notifications: [n()], unread: 1, next_cursor: 'c2' }));
    const page = await fetchNotifications({ limit: 20, cursor: 'c1' });
    const [url, init] = mockedSignedFetch.mock.calls[0];
    expect(url).toBe('https://agents.example/api/notifications?limit=20&cursor=c1');
    expect(init).toMatchObject({ method: 'GET' });
    expect(page).toEqual({ notifications: [n()], unread: 1, next_cursor: 'c2' });
  });

  it('defaults to 50 and clamps the limit to 1..100', async () => {
    mockedSignedFetch.mockImplementation(async () => jsonResponse({ notifications: [], unread: 0, next_cursor: null }));
    await fetchNotifications();
    await fetchNotifications({ limit: 500 });
    await fetchNotifications({ limit: 0 });
    const urls = mockedSignedFetch.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual([
      'https://agents.example/api/notifications?limit=50',
      'https://agents.example/api/notifications?limit=100',
      'https://agents.example/api/notifications?limit=1',
    ]);
  });

  it('throws on 404 (route not deployed yet) instead of returning an empty inbox', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ message: 'Not Found' }, 404));
    await expect(fetchNotifications()).rejects.toThrow(/404.*not deployed.*Not Found/);
  });

  it('hints "not deployed" on a list 404 even with the handler body', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ error: 'not_found' }, 404));
    await expect(fetchNotifications()).rejects.toThrow(/not deployed/);
  });

  it('classifies an expired operator session (getAwsCredentials throwing) as auth', async () => {
    mockedSignedFetch.mockRejectedValue(
      new Error('Cognito session missing or expired. Sign in via the Hosted UI before invoking SigV4-protected routes.'),
    );
    const err = await fetchNotifications().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationsError);
    expect((err as NotificationsError).kind).toBe('auth');
    expect((err as Error).message).toMatch(/session has expired/);
  });

  it('classifies a Cognito NotAuthorizedException as auth', async () => {
    const e = new Error('Invalid login token. Token expired: 1700000000 >= 1600000000');
    e.name = 'NotAuthorizedException';
    mockedSignedFetch.mockRejectedValue(e);
    await expect(fetchNotifications()).rejects.toMatchObject({ kind: 'auth' });
  });

  it('a network failure is a network error, not auth', async () => {
    mockedSignedFetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(fetchNotifications()).rejects.toMatchObject({ kind: 'network' });
  });

  it('passes an abort signal to signedFetch and aborts it on the deadline', async () => {
    vi.useFakeTimers();
    try {
      mockedSignedFetch.mockReturnValue(new Promise(() => {}));
      const p = fetchNotifications({ timeoutMs: 500 }).catch((e: unknown) => e);
      const init = mockedSignedFetch.mock.calls[0][1] as RequestInit;
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(501);
      expect(await p).toMatchObject({ kind: 'timeout' });
      expect(init.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('covers a hung body read with the same deadline', async () => {
    vi.useFakeTimers();
    try {
      const hung = { ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response;
      mockedSignedFetch.mockResolvedValue(hung);
      const p = fetchNotifications({ timeoutMs: 500 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(501);
      expect(await p).toMatchObject({ kind: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads an API 403 for expired credentials as auth', async () => {
    mockedSignedFetch.mockResolvedValue(
      jsonResponse({ message: 'The security token included in the request is expired' }, 403),
    );
    await expect(fetchNotifications()).rejects.toMatchObject({ kind: 'auth', status: 403 });
    mockedSignedFetch.mockResolvedValue(jsonResponse({ message: 'Signature expired: 20261206T000000Z is now earlier than …' }, 403));
    await expect(markAllNotificationsRead()).rejects.toMatchObject({ kind: 'auth' });
  });

  it('keeps any other 403 an http error (no sign-in loop for a policy problem)', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ message: 'Forbidden' }, 403));
    await expect(fetchNotifications()).rejects.toMatchObject({ kind: 'http', status: 403 });
  });

  it('times out a hung request', async () => {
    vi.useFakeTimers();
    try {
      mockedSignedFetch.mockReturnValue(new Promise(() => {}));
      const p = fetchNotifications({ timeoutMs: 1000 }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1001);
      const err = await p;
      expect(err).toMatchObject({ kind: 'timeout' });
      expect((err as Error).message).toMatch(/timed out after 1s/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws on a 5xx with the handler detail', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ error: 'ddb_error', detail: 'throttled' }, 500));
    await expect(fetchNotifications()).rejects.toThrow('agents-api GET /notifications → 500 · ddb_error · throttled');
  });

  it('throws on a malformed body', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ items: [] }));
    await expect(fetchNotifications()).rejects.toThrow(/no `notifications` array/);
  });

  it('throws without calling the API when the build is not configured', async () => {
    env.base = '';
    await expect(fetchNotifications()).rejects.toThrow(NOT_CONFIGURED_MESSAGE);
    expect(mockedSignedFetch).not.toHaveBeenCalled();
  });

  it('fetchUnreadCount reads `unread` from a limit=1 page', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ notifications: [n()], unread: 12, next_cursor: 'x' }));
    expect(await fetchUnreadCount()).toBe(12);
    expect(String(mockedSignedFetch.mock.calls[0][0])).toContain('limit=1');
  });
});

describe('parseNotificationsPage', () => {
  it('accepts the contract and normalises an empty cursor to null', () => {
    expect(parseNotificationsPage({ notifications: [], unread: 0, next_cursor: '' }).next_cursor).toBeNull();
    expect(parseNotificationsPage({ notifications: [], unread: 0 }).next_cursor).toBeNull();
  });

  it('rejects an unknown severity', () => {
    expect(() =>
      parseNotificationsPage({ notifications: [{ ...n(), severity: 'fatal' }], unread: 1, next_cursor: null }),
    ).toThrow(/row 0/);
  });

  it('rejects a missing or negative unread count', () => {
    expect(() => parseNotificationsPage({ notifications: [], next_cursor: null })).toThrow(/unread/);
    expect(() => parseNotificationsPage({ notifications: [], unread: -1, next_cursor: null })).toThrow(/unread/);
  });
});

describe('mark read', () => {
  it('POSTs /notifications/{id}/read with the id encoded', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ id: 'a/b', read_at: '2026-12-05T11:00:00Z' }));
    expect(await markNotificationRead('a/b')).toEqual({ id: 'a/b', read_at: '2026-12-05T11:00:00Z' });
    const [url, init] = mockedSignedFetch.mock.calls[0];
    expect(url).toBe('https://agents.example/api/notifications/a%2Fb/read');
    expect(init).toMatchObject({ method: 'POST' });
  });

  it('POSTs /notifications/read-all and returns `marked`', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ marked: 4 }));
    expect(await markAllNotificationsRead()).toBe(4);
    expect(mockedSignedFetch.mock.calls[0][0]).toBe('https://agents.example/api/notifications/read-all');
  });

  it('throws when a mark-read fails', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({}, 403));
    await expect(markNotificationRead('n1')).rejects.toMatchObject({ kind: 'http', status: 403 });
  });

  it("reads the handler's own 404 not_found on a row as `gone`, without the not-deployed hint", async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ error: 'not_found' }, 404));
    const err = (await markNotificationRead('n1').catch((e: unknown) => e)) as NotificationsError;
    expect(err.kind).toBe('gone');
    expect(err.message).not.toMatch(/not deployed/);
  });

  it("reads the handler's catch-all 404 (with routeKey) as a missing route, not an expired row", async () => {
    mockedSignedFetch.mockResolvedValue(
      jsonResponse({ error: 'not_found', routeKey: 'POST /notifications/{id}/read' }, 404),
    );
    const err = (await markNotificationRead('n1').catch((e: unknown) => e)) as NotificationsError;
    expect(err.kind).toBe('http');
    expect(err.message).toMatch(/not deployed/);
  });

  it('reads a gateway 404 on a row route as a missing route', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ message: 'Not Found' }, 404));
    const err = (await markNotificationRead('n1').catch((e: unknown) => e)) as NotificationsError;
    expect(err.kind).toBe('http');
    expect(err.message).toMatch(/not deployed/);
  });

  it('rejects an off-contract read-all body', async () => {
    mockedSignedFetch.mockResolvedValue(jsonResponse({ marked: 'all' }));
    await expect(markAllNotificationsRead()).rejects.toMatchObject({ kind: 'contract' });
  });
});

describe('formatUnreadBadge', () => {
  it('hides at zero and on nonsense', () => {
    expect(formatUnreadBadge(0)).toBeNull();
    expect(formatUnreadBadge(null)).toBeNull();
    expect(formatUnreadBadge(Number.NaN)).toBeNull();
    expect(formatUnreadBadge(-3)).toBeNull();
  });
  it('shows the count up to 99, then 99+', () => {
    expect(formatUnreadBadge(1)).toBe('1');
    expect(formatUnreadBadge(99)).toBe('99');
    expect(formatUnreadBadge(100)).toBe('99+');
  });
});

describe('relativeTime', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  it('buckets by age', () => {
    expect(relativeTime('2026-12-05T11:59:50Z', now)).toBe('just now');
    expect(relativeTime('2026-12-05T11:55:00Z', now)).toBe('5m ago');
    expect(relativeTime('2026-12-05T09:00:00Z', now)).toBe('3h ago');
    expect(relativeTime('2026-12-03T12:00:00Z', now)).toBe('2d ago');
    expect(relativeTime('2026-09-01T12:00:00Z', now)).toBe('Sep 1, 2026');
  });
  it('is empty for an unparseable timestamp', () => {
    expect(relativeTime('x', now)).toBe('');
  });
});

describe('list helpers', () => {
  const list = [
    n({ id: 'a', severity: 'error' }),
    n({ id: 'b', severity: 'warning', read_at: '2026-12-05T10:30:00Z' }),
    n({ id: 'c', severity: 'info' }),
  ];

  it('filters by severity and unread state', () => {
    expect(filterNotifications(list, { severity: 'all', unreadOnly: false }).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(filterNotifications(list, { severity: 'warning', unreadOnly: false }).map((x) => x.id)).toEqual(['b']);
    expect(filterNotifications(list, { severity: 'all', unreadOnly: true }).map((x) => x.id)).toEqual(['a', 'c']);
    expect(filterNotifications(list, { severity: 'warning', unreadOnly: true })).toEqual([]);
  });

  it('appends a page without duplicating ids', () => {
    expect(appendPage(list, [n({ id: 'c' }), n({ id: 'd' })]).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('marks one or all rows read without touching already-read ones', () => {
    const one = withRead(list, 'a', 'T1');
    expect(one.find((x) => x.id === 'a')?.read_at).toBe('T1');
    expect(one.find((x) => x.id === 'c')?.read_at).toBeNull();
    const all = withAllRead(list, 'T2');
    expect(all.map((x) => x.read_at)).toEqual(['T2', '2026-12-05T10:30:00Z', 'T2']);
  });
});

describe('classifyLink', () => {
  it('routes in-app paths through the router', () => {
    expect(classifyLink('/agents/ren')).toEqual({ kind: 'internal', to: '/agents/ren' });
  });
  it('opens http(s) URLs externally', () => {
    expect(classifyLink('https://github.com/x/y/actions/runs/1')).toEqual({
      kind: 'external',
      href: 'https://github.com/x/y/actions/runs/1',
    });
  });
  it('never makes javascript:, protocol-relative or junk links clickable', () => {
    expect(classifyLink('javascript:alert(1)').kind).toBe('text');
    expect(classifyLink('//evil.example/x').kind).toBe('text');
    expect(classifyLink('see run 42').kind).toBe('text');
  });
});

describe('bell state + change signal', () => {
  it('announce dispatches the known count and caches it for the next nav mount', () => {
    const spy = vi.fn();
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, spy);
    announceNotificationsChanged(3);
    window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, spy);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][0] as CustomEvent).detail).toEqual({ unread: 3 });
    expect(cachedUnread()).toEqual({ kind: 'count', count: 3 });
  });

  it('the cache expires after UNREAD_CACHE_MS', () => {
    announceNotificationsChanged(1);
    expect(cachedUnread(Date.now() + UNREAD_CACHE_MS + 1)).toBeNull();
  });

  it('loadUnreadState caches a count but not a failure', async () => {
    mockedSignedFetch.mockResolvedValueOnce(jsonResponse({ notifications: [], unread: 4, next_cursor: null }));
    expect(await loadUnreadState()).toEqual({ kind: 'count', count: 4 });
    expect(cachedUnread()).toEqual({ kind: 'count', count: 4 });

    resetUnreadCache();
    mockedSignedFetch.mockResolvedValueOnce(jsonResponse({ message: 'Internal Server Error' }, 500));
    const s = await loadUnreadState();
    expect(s?.kind).toBe('unavailable');
    expect(s?.kind === 'unavailable' && s.message).toMatch(/500/);
    expect(cachedUnread()).toBeNull();
  });

  it('a failed read clears a cached success, so the old number cannot come back', async () => {
    mockedSignedFetch.mockResolvedValueOnce(jsonResponse({ notifications: [], unread: 4, next_cursor: null }));
    await loadUnreadState();
    expect(cachedUnread()).toEqual({ kind: 'count', count: 4 });
    mockedSignedFetch.mockResolvedValueOnce(jsonResponse({}, 503));
    expect((await loadUnreadState())?.kind).toBe('unavailable');
    expect(cachedUnread()).toBeNull();
  });

  it('a read that started before an announce is dropped — result and cache write', async () => {
    let resolve!: (r: Response) => void;
    mockedSignedFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)));
    const p = loadUnreadState();
    announceNotificationsChanged(1);
    resolve(jsonResponse({ notifications: [], unread: 9, next_cursor: null }));
    expect(await p).toBeNull();
    expect(cachedUnread()).toEqual({ kind: 'count', count: 1 });
  });

  it('a failure that started before an announce does not clear the announced count', async () => {
    let resolve!: (r: Response) => void;
    mockedSignedFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)));
    const p = loadUnreadState();
    announceNotificationsChanged(2);
    resolve(jsonResponse({}, 500));
    expect(await p).toBeNull();
    expect(cachedUnread()).toEqual({ kind: 'count', count: 2 });
  });

  it('builds the phone menu label per state', () => {
    expect(menuButtonLabel(null)).toBe('Open menu');
    expect(menuButtonLabel({ kind: 'off' })).toBe('Open menu');
    expect(menuButtonLabel({ kind: 'count', count: 0 })).toBe('Open menu');
    expect(menuButtonLabel({ kind: 'count', count: 1 })).toBe('Open menu, 1 unread notification');
    expect(menuButtonLabel({ kind: 'count', count: 3 })).toBe('Open menu, 3 unread notifications');
    expect(menuButtonLabel({ kind: 'count', count: 120 })).toBe('Open menu, 99+ unread notifications');
    expect(menuButtonLabel({ kind: 'unavailable', message: 'x' })).toBe('Open menu, unread count unavailable');
    expect(unreadPhrase({ kind: 'unavailable', message: 'x' })).toBe('unread count unavailable');
  });

  it('loadUnreadState is `off` (no marker) when the build cannot reach the API', async () => {
    env.base = '';
    expect(await loadUnreadState()).toEqual({ kind: 'off' });
    expect(mockedSignedFetch).not.toHaveBeenCalled();
  });
});

describe('withoutNotification', () => {
  it('drops the row by id', () => {
    expect(withoutNotification([n({ id: 'a' }), n({ id: 'b' })], 'a').map((x) => x.id)).toEqual(['b']);
  });
});

describe('outcomeUnknown', () => {
  it('is true for timeouts, network failures, off-contract bodies and 5xx', () => {
    expect(outcomeUnknown(new NotificationsError('timeout', 't'))).toBe(true);
    expect(outcomeUnknown(new NotificationsError('network', 'n'))).toBe(true);
    expect(outcomeUnknown(new NotificationsError('contract', 'c'))).toBe(true);
    expect(outcomeUnknown(new NotificationsError('http', 'h', 502))).toBe(true);
    expect(outcomeUnknown(new Error('unclassified'))).toBe(true);
  });
  it('is false for definite refusals', () => {
    expect(outcomeUnknown(new NotificationsError('http', 'h', 403))).toBe(false);
    expect(outcomeUnknown(new NotificationsError('auth', 'a'))).toBe(false);
    expect(outcomeUnknown(new NotificationsError('gone', 'g', 404))).toBe(false);
  });
});

describe('inboxReducer', () => {
  const page = (rows: WorkforceNotification[], unread: number, next_cursor: string | null = null) => ({
    notifications: rows,
    unread,
    next_cursor,
  });
  const A = n({ id: 'a' });
  const B = n({ id: 'b', severity: 'warning' });
  const C = n({ id: 'c', severity: 'info' });
  function ready(rows: WorkforceNotification[], unread: number, cursor: string | null = null): InboxState {
    let st = inboxReducer(INBOX_INITIAL, { type: 'load', gen: 1 });
    st = inboxReducer(st, { type: 'loaded', gen: 1, page: page(rows, unread, cursor) });
    return st;
  }

  it('a mark-read that lands while a load-more is in flight survives the load-more', () => {
    let st = ready([A, B], 2, 'c2');
    // load-more requested (gen 1) … mark-read of A resolves first …
    st = inboxReducer(st, { type: 'read', gen: 1, id: 'a', readAt: 'T1' });
    // … then the load-more lands with a stale copy of A and stale-high unread.
    st = inboxReducer(st, { type: 'more', gen: 1, page: page([{ ...A }, C], 3) });
    expect(st.items.map((x) => [x.id, x.read_at])).toEqual([
      ['a', 'T1'],
      ['b', null],
      ['c', null],
    ]);
    expect(st.unread).toBe(1);
    // A second mark-read of the same row cannot decrement again.
    st = inboxReducer(st, { type: 'read', gen: 1, id: 'a', readAt: 'T2' });
    expect(st.unread).toBe(1);
  });

  it('drops every result from an older generation', () => {
    let st = ready([A, B], 2, 'c2');
    st = inboxReducer(st, { type: 'load', gen: 2 });
    st = inboxReducer(st, { type: 'loaded', gen: 2, page: page([A, B], 2) });
    const before = st;
    st = inboxReducer(st, { type: 'read', gen: 1, id: 'a', readAt: 'T' });
    st = inboxReducer(st, { type: 'gone', gen: 1, id: 'b' });
    st = inboxReducer(st, { type: 'allRead', gen: 1, readAt: 'T' });
    st = inboxReducer(st, { type: 'more', gen: 1, page: page([C], 9) });
    st = inboxReducer(st, { type: 'loaded', gen: 1, page: page([], 0) });
    expect(st).toBe(before);
  });

  it('never turns a list that is reloading into an empty one', () => {
    let st = ready([A], 1);
    st = inboxReducer(st, { type: 'load', gen: 2 });
    st = inboxReducer(st, { type: 'read', gen: 2, id: 'a', readAt: 'T' });
    st = inboxReducer(st, { type: 'gone', gen: 2, id: 'a' });
    st = inboxReducer(st, { type: 'allRead', gen: 2, readAt: 'T' });
    expect(st.status).toBe('loading');
    // …and no decrement lands on top of the fresh server count.
    st = inboxReducer(st, { type: 'loaded', gen: 2, page: page([A], 1) });
    expect(st.unread).toBe(1);
    expect(st.items[0].read_at).toBeNull();
  });

  it('gone removes the row and decrements only if it was unread', () => {
    let st = ready([A, { ...B, read_at: 'T0' }], 1);
    st = inboxReducer(st, { type: 'gone', gen: 1, id: 'b' });
    expect(st.unread).toBe(1);
    st = inboxReducer(st, { type: 'gone', gen: 1, id: 'a' });
    expect(st.unread).toBe(0);
    expect(st.items).toEqual([]);
  });

  it('allRead marks every row and zeroes the count; unreadOverride wins over the server count', () => {
    let st = inboxReducer(ready([A, B], 2), { type: 'allRead', gen: 1, readAt: 'T' });
    expect(st.unread).toBe(0);
    expect(st.items.every((x) => x.read_at === 'T')).toBe(true);
    st = inboxReducer(st, { type: 'load', gen: 2 });
    st = inboxReducer(st, { type: 'loaded', gen: 2, page: page([A, B], 5), unreadOverride: 1 });
    expect(st.unread).toBe(1);
  });
});
