// Component test for /notifications.
//
// What it guards: rows render severity, title, body, source, the agent
// link (to the console's /agents/:slug route) and the notification link;
// unread rows are marked; the severity and unread-only filters work; per-row
// and bulk mark-read call the API and announce the change to the bell;
// "Load more" follows next_cursor; and — C-4 — a failing read (a 404 while
// the backend is not deployed) renders a loud error, never an empty inbox.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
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

// WorkforceLayout pulls the whole nav (search, auth, manifest loads); the
// page's own markup is what's under test.
vi.mock('../components/WorkforceLayout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import {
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
    expect(mAnnounce).toHaveBeenCalledTimes(1);
    expect(screen.getByText('1 unread')).toBeInTheDocument();
  });

  it('marks all read and tells the bell', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR, WARN], unread: 2, next_cursor: null });
    mReadAll.mockResolvedValue(2);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
    await screen.findByText('0 unread');
    expect(screen.queryAllByRole('button', { name: /^Mark read/ })).toHaveLength(0);
    expect(mAnnounce).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('surfaces a failed mark-read instead of pretending it worked', async () => {
    mFetch.mockResolvedValue({ notifications: [ERR], unread: 1, next_cursor: null });
    mRead.mockRejectedValue(new Error('agents-api POST /notifications/n1/read → 500'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read: article-level2 run threw' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/500/);
    expect(screen.getByRole('article', { name: /Error, unread/ })).toBeInTheDocument();
    expect(mAnnounce).not.toHaveBeenCalled();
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
