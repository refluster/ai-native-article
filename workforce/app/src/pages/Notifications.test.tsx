// Component test for /notifications.
//
// What it guards: rows render severity, title, body, source, the agent
// link (to the console's /agents/:slug route) and the notification link;
// unread rows are marked; the severity and unread-only filters work; per-row
// and bulk mark-read call the API and announce the change to the bell;
// "Load more" follows next_cursor; and — C-4 — a failing read (a 404 while
// the backend is not deployed) renders a loud error, never an empty inbox.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../lib/notifications', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/notifications')>();
  return {
    ...real,
    fetchNotifications: vi.fn(),
    markNotificationRead: vi.fn(),
    markAllNotificationsRead: vi.fn(),
    announceNotificationsChanged: vi.fn(),
  };
});

vi.mock('../lib/auth', () => ({ signIn: vi.fn().mockResolvedValue(undefined) }));

// WorkforceLayout pulls the whole nav (search, auth, manifest loads); the
// page's own markup is what's under test.
vi.mock('../components/WorkforceLayout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { signIn } from '../lib/auth';
import {
  NotificationsError,
  announceNotificationsChanged,
  fetchNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type WorkforceNotification,
} from '../lib/notifications';
import Notifications from './Notifications';

const mFetch = vi.mocked(fetchNotifications);
const mRead = vi.mocked(markNotificationRead);
const mReadAll = vi.mocked(markAllNotificationsRead);
const mAnnounce = vi.mocked(announceNotificationsChanged);
const mSignIn = vi.mocked(signIn);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ERR: WorkforceNotification = {
  id: 'n1',
  created_at: '2026-12-05T10:00:00Z',
  severity: 'error',
  source: 'orchestrator',
  title: 'article-level2 run threw',
  body: 'W-1 exit 2: body cut off mid-sentence',
  agent_slug: 'ren',
  link: 'https://github.com/refluster/ai-native-article/actions/runs/1',
  read_at: null,
};
const WARN: WorkforceNotification = {
  id: 'n2',
  created_at: '2026-12-05T08:00:00Z',
  severity: 'warning',
  source: 'wf-podcast',
  title: 'Podcast queue stalled',
  body: 'No episode advanced for 26h.',
  agent_slug: null,
  link: '/projects/podcast',
  read_at: null,
};
const INFO: WorkforceNotification = {
  id: 'n3',
  created_at: '2026-12-04T08:00:00Z',
  severity: 'info',
  source: 'deploy',
  title: 'Article site deployed',
  body: '',
  agent_slug: null,
  link: null,
  read_at: '2026-12-04T09:00:00Z',
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/notifications']}>
      <Notifications />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mFetch.mockReset();
  mRead.mockReset();
  mReadAll.mockReset();
  mAnnounce.mockReset();
  mSignIn.mockClear();
});
afterEach(cleanup);

describe('Notifications page', () => {
  it('renders each row with severity, title, body, source, agent and link', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN, INFO], unread: 2, next_cursor: null });
    renderPage();
    const row = await screen.findByRole('article', { name: /Error, unread: article-level2 run threw/ });
    expect(within(row).getByText('W-1 exit 2: body cut off mid-sentence')).toBeInTheDocument();
    expect(within(row).getByText('orchestrator')).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'ren' })).toHaveAttribute('href', '/agents/ren');
    const ext = within(row).getByRole('link', { name: /actions\/runs\/1/ });
    expect(ext).toHaveAttribute('target', '_blank');
    expect(within(row).getByText(/2026-12-05 10:00 UTC/)).toBeInTheDocument();

    const warn = screen.getByRole('article', { name: /Warning, unread: Podcast queue stalled/ });
    expect(within(warn).getByRole('link', { name: '/projects/podcast' })).toHaveAttribute('href', '/projects/podcast');

    // Read rows are not marked unread and offer no mark-read button.
    const info = screen.getByRole('article', { name: 'Info: Article site deployed' });
    expect(within(info).queryByRole('button', { name: /Mark read/ })).toBeNull();
    expect(screen.getByText('2 unread')).toBeInTheDocument();
  });

  it('filters by severity and unread-only', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN, INFO], unread: 2, next_cursor: null });
    renderPage();
    await screen.findByText('article-level2 run threw');

    fireEvent.click(screen.getByRole('button', { name: 'Warning' }));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByText('Podcast queue stalled')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }));
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.queryByText('Article site deployed')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Info' }));
    expect(screen.getByText('Nothing matches these filters')).toBeInTheDocument();
  });

  it('marks one row read and tells the bell', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN], unread: 2, next_cursor: null });
    mRead.mockResolvedValue({ id: 'n1', read_at: '2026-12-05T12:00:00Z' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read: article-level2 run threw' }));
    await screen.findByRole('article', { name: 'Error: article-level2 run threw' });
    expect(mRead).toHaveBeenCalledWith('n1');
    // The bell gets the count the page knows, not a re-read.
    expect(mAnnounce).toHaveBeenCalledWith(1);
    expect(screen.getByText('1 unread')).toBeInTheDocument();
  });

  it('marks all read and tells the bell', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN], unread: 2, next_cursor: null });
    mReadAll.mockResolvedValue(2);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    await screen.findByText('0 unread');
    expect(screen.queryAllByRole('button', { name: /^Mark read/ })).toHaveLength(0);
    expect(mAnnounce).toHaveBeenCalledWith(0);
    expect(mFetch).toHaveBeenCalledTimes(1); // no reload when marked <= known
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('drops a row the API reports as expired (404 not_found) and says so', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN], unread: 2, next_cursor: null });
    mRead.mockRejectedValue(new NotificationsError('gone', 'agents-api POST /notifications/n1/read → 404 · not_found', 404));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read: article-level2 run threw' }));
    expect(await screen.findByText(/had already expired and was removed/)).toBeInTheDocument();
    expect(screen.queryByText('article-level2 run threw')).toBeNull();
    expect(screen.getByText('1 unread')).toBeInTheDocument();
    expect(mAnnounce).toHaveBeenCalledWith(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('mark all read: reloads and tells the operator when more were marked than it knew of', async () => {
    const NEW = { ...ERR, id: 'n0', title: 'Fresh failure', created_at: '2026-12-05T11:00:00Z' };
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR, WARN], unread: 2, next_cursor: null })
      .mockResolvedValueOnce({
        notifications: [
          { ...NEW, read_at: '2026-12-05T12:00:00Z' },
          { ...ERR, read_at: '2026-12-05T12:00:00Z' },
          { ...WARN, read_at: '2026-12-05T12:00:00Z' },
        ],
        unread: 0,
        next_cursor: null,
      });
    mReadAll.mockResolvedValue(3);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    expect(await screen.findByText('1 new notification arrived and was also marked read.')).toBeInTheDocument();
    expect(await screen.findByText('Fresh failure')).toBeInTheDocument();
    expect(mFetch).toHaveBeenCalledTimes(2);
    expect(mAnnounce).toHaveBeenCalledWith(0);
  });

  it('surfaces a refused mark-all (4xx) and leaves rows unread', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN], unread: 2, next_cursor: null });
    mReadAll.mockRejectedValue(new NotificationsError('http', 'agents-api POST /notifications/read-all → 403 · Forbidden', 403));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not mark all notifications read: agents-api POST /notifications/read-all → 403 · Forbidden',
    );
    expect(screen.getAllByRole('button', { name: /^Mark read/ })).toHaveLength(2);
    expect(screen.getByText('2 unread')).toBeInTheDocument();
    expect(mAnnounce).not.toHaveBeenCalledWith(0);
    expect(mFetch).toHaveBeenCalledTimes(1);
  });

  it('surfaces a refused mark-read (4xx) instead of pretending it worked', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR], unread: 1, next_cursor: null });
    mRead.mockRejectedValue(new NotificationsError('http', 'agents-api POST /notifications/n1/read → 403', 403));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read: article-level2 run threw' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/403/);
    expect(screen.getByRole('article', { name: /Error, unread/ })).toBeInTheDocument();
    expect(mAnnounce).not.toHaveBeenCalledWith(0);
  });

  it('a mark-read with an unknown outcome (timeout) reloads and says so', async () => {
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR, WARN], unread: 2, next_cursor: null })
      .mockResolvedValueOnce({ notifications: [{ ...ERR, read_at: '2026-12-05T12:00:00Z' }, WARN], unread: 1, next_cursor: null });
    mRead.mockRejectedValue(new NotificationsError('timeout', 'agents-api POST /notifications/n1/read timed out after 20s'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read: article-level2 run threw' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      /Could not confirm whether "article-level2 run threw" was marked read \(.*timed out.*\)\. The list was reloaded/,
    );
    await screen.findByRole('article', { name: 'Error: article-level2 run threw' });
    expect(mFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByText('1 unread')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a mark-all with an unknown outcome (5xx) reloads and says so', async () => {
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR, WARN], unread: 2, next_cursor: null })
      .mockResolvedValueOnce({ notifications: [ERR, WARN], unread: 2, next_cursor: null });
    mReadAll.mockRejectedValue(new NotificationsError('http', 'agents-api POST /notifications/read-all → 502', 502));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    expect(await screen.findByText(/Could not confirm whether all notifications were marked read/)).toBeInTheDocument();
    await waitFor(() => expect(mFetch).toHaveBeenCalledTimes(2));
    expect(await screen.findAllByRole('button', { name: /^Mark read/ })).toHaveLength(2);
  });

  it('a mark-read that lands while load more is in flight is not undone by it', async () => {
    const more = deferred<Awaited<ReturnType<typeof fetchNotifications>>>();
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR, WARN], unread: 2, next_cursor: 'c2' })
      .mockReturnValueOnce(more.promise);
    mRead.mockResolvedValue({ id: 'n1', read_at: '2026-12-05T12:00:00Z' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark read: article-level2 run threw' }));
    await screen.findByRole('article', { name: 'Error: article-level2 run threw' });
    expect(screen.getByText('1 unread')).toBeInTheDocument();
    // The load-more lands with a stale unread copy of n1 and a stale-high count.
    await act(async () => more.resolve({ notifications: [{ ...ERR }, INFO], unread: 3, next_cursor: null }));
    expect(screen.getByRole('article', { name: 'Error: article-level2 run threw' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark read: article-level2 run threw' })).toBeNull();
    expect(screen.getByText('Article site deployed')).toBeInTheDocument();
    expect(screen.getByText('1 unread')).toBeInTheDocument();
    expect(mAnnounce).toHaveBeenLastCalledWith(1);
  });

  it('announces the freshly loaded count to the bell', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN], unread: 7, next_cursor: 'c2' });
    renderPage();
    await screen.findByText('7 unread');
    expect(mAnnounce).toHaveBeenCalledWith(7);
  });

  it('"Unread only" with nothing unread says all caught up and offers to clear the filter', async () => {
    mFetch.mockResolvedValue({ notifications: [INFO], unread: 0, next_cursor: null });
    renderPage();
    await screen.findByText('Article site deployed');
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }));
    expect(screen.getByText('All caught up — no unread notifications')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all notifications' }));
    expect(screen.getByText('Article site deployed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unread only' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('puts the full URL in the title of a (truncated) link', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR], unread: 1, next_cursor: null });
    renderPage();
    const link = await screen.findByRole('link', { name: /actions\/runs\/1/ });
    expect(link).toHaveAttribute('title', 'https://github.com/refluster/ai-native-article/actions/runs/1');
  });

  it('loads more via next_cursor', async () => {
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR], unread: 2, next_cursor: 'c2' })
      .mockResolvedValueOnce({ notifications: [WARN], unread: 2, next_cursor: null });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByText('Podcast queue stalled');
    expect(mFetch).toHaveBeenLastCalledWith({ limit: 50, cursor: 'c2' });
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('keeps the rows and shows an inline error when load more fails', async () => {
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR], unread: 1, next_cursor: 'c2' })
      .mockRejectedValueOnce(new Error('agents-api GET /notifications → 502'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load older notifications: agents-api GET /notifications → 502');
    expect(screen.getByText('article-level2 run threw')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
  });

  it('load more does not raise a locally lower unread count when it adds no rows', async () => {
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR, WARN], unread: 2, next_cursor: 'c2' })
      .mockResolvedValueOnce({ notifications: [WARN], unread: 2, next_cursor: null }); // stale GSI, duplicate row
    mRead.mockResolvedValue({ id: 'n1', read_at: '2026-12-05T12:00:00Z' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read: article-level2 run threw' }));
    await screen.findByText('1 unread');
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
    expect(screen.getByText('1 unread')).toBeInTheDocument();
  });

  it('drops a load-more result that lands after the list was reloaded', async () => {
    const OLD = { ...INFO, id: 'old', title: 'Stale page row', read_at: null };
    const more = deferred<Awaited<ReturnType<typeof fetchNotifications>>>();
    mFetch
      .mockResolvedValueOnce({ notifications: [ERR], unread: 1, next_cursor: 'c2' })
      .mockReturnValueOnce(more.promise)
      .mockResolvedValueOnce({ notifications: [{ ...ERR, read_at: 'T' }], unread: 0, next_cursor: null });
    mReadAll.mockResolvedValue(5); // more than known → reload
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
    await screen.findByText(/4 new notifications arrived/);
    await screen.findByRole('article', { name: 'Error: article-level2 run threw' });
    more.resolve({ notifications: [OLD], unread: 9, next_cursor: 'c3' });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Stale page row')).toBeNull();
    expect(screen.getByText('0 unread')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('renders an off-contract 200 body as the error panel, not an empty list', async () => {
    const real = await vi.importActual<typeof import('../lib/notifications')>('../lib/notifications');
    mFetch.mockImplementation(async () => real.parseNotificationsPage({ items: [], total: 0 }));
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load notifications');
    expect(alert).toHaveTextContent('no `notifications` array');
    expect(screen.queryByText('No notifications')).toBeNull();
  });

  it('offers sign-in when the operator session has expired', async () => {
    mFetch.mockRejectedValue(new NotificationsError('auth', 'Your operator session has expired — sign in again.'));
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Session expired');
    fireEvent.click(within(alert).getByRole('button', { name: 'Sign in again' }));
    expect(mSignIn).toHaveBeenCalledWith('/notifications');
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('does not offer sign-in for an ordinary failure', async () => {
    mFetch.mockRejectedValue(new NotificationsError('http', 'agents-api GET /notifications → 500', 500));
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(within(alert).queryByRole('button', { name: 'Sign in again' })).toBeNull();
  });

  it('shows "No notifications" only when the API returns zero rows', async () => {
    mFetch.mockResolvedValue({ notifications: [], unread: 0, next_cursor: null });
    renderPage();
    expect(await screen.findByText('No notifications')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders a loud error, not an empty inbox, when the read fails (404 before deploy)', async () => {
    mFetch.mockRejectedValue(
      new Error('agents-api GET /notifications → 404 · the notifications route is not deployed on this API'),
    );
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load notifications');
    expect(alert).toHaveTextContent('404');
    expect(screen.queryByText('No notifications')).toBeNull();

    mFetch.mockResolvedValue({ notifications: [ERR], unread: 1, next_cursor: null });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('article-level2 run threw')).toBeInTheDocument());
  });

  it('shows a loading state while the first page is in flight', () => {
    mFetch.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading notifications');
  });
});
