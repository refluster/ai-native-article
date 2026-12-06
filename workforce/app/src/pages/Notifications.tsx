// /notifications — the operator's attention inbox: a cadence run that
// threw, the podcast queue stalling, anything the workforce wants a human
// to see. Newest first, filterable by severity and unread state, with
// per-row and bulk "mark read".
//
// Data comes from the agents-api `/notifications` routes via
// lib/notifications.ts (SigV4, like the console's other operator calls).
// C-4: a failed read — including a 404 while the route is not deployed and
// an off-contract body — renders a loud error panel, never an empty inbox.
// "No notifications" only ever means the API answered with zero rows. An
// expired operator session gets a sign-in action, not just Retry.
//
// The unread count shown here is the page's own bookkeeping after the first
// read: the backend count is eventually consistent, so after a mark-read the
// page trusts what it just did and publishes that number to the bell
// (announceNotificationsChanged) instead of re-reading a stale index.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import WorkforceLayout from '../components/WorkforceLayout';
import { LoadingRegion, Skeleton, SkeletonText } from '../components/Skeleton';
import { fmtUtc } from '../lib/datetime';
import { signIn } from '../lib/auth';
import {
  NOTIFICATIONS_LIMIT_DEFAULT,
  NotificationsError,
  SEVERITIES,
  announceNotificationsChanged,
  appendPage,
  classifyLink,
  fetchNotifications,
  filterNotifications,
  isAuthError,
  markAllNotificationsRead,
  markNotificationRead,
  relativeTime,
  withAllRead,
  withRead,
  withoutNotification,
  type NotificationSeverity,
  type SeverityFilter,
  type WorkforceNotification,
} from '../lib/notifications';
import { SITE_DISPLAY_NAME } from '../config/site';

// Severity colour lives on the dot and the rail. The label text carries it
// too where the token clears contrast on white; the warning amber does not,
// so its label is plain on-surface.
const SEVERITY_META: Record<NotificationSeverity, { label: string; dot: string; text: string; rail: string }> = {
  error: { label: 'Error', dot: 'bg-wf-throwing', text: 'text-wf-throwing', rail: 'border-l-wf-throwing' },
  warning: { label: 'Warning', dot: 'bg-wf-paused', text: 'text-wf-on-surface', rail: 'border-l-wf-paused' },
  info: { label: 'Info', dot: 'bg-wf-secondary', text: 'text-wf-secondary', rail: 'border-l-wf-secondary' },
};

const FILTERS: { value: SeverityFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  ...SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label })),
];

/** A failure shown to the operator; `auth` adds the sign-in action. */
interface Problem {
  message: string;
  auth: boolean;
}

function toProblem(err: unknown, prefix = ''): Problem {
  const message = err instanceof Error ? err.message : String(err);
  return { message: `${prefix}${message}`, auth: isAuthError(err) };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export default function Notifications() {
  const [items, setItems] = useState<WorkforceNotification[] | null>(null);
  const [unread, setUnreadState] = useState(0);
  const unreadRef = useRef(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<Problem | null>(null);
  const [actionError, setActionError] = useState<Problem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [markingAll, setMarkingAll] = useState(false);
  const [severity, setSeverity] = useState<SeverityFilter>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);
  // Bumped by every full (re)load; a load-more that started under an older
  // generation drops its result instead of appending to the new list.
  const generation = useRef(0);

  const setUnread = useCallback((n: number) => {
    const v = Math.max(0, n);
    unreadRef.current = v;
    setUnreadState(v);
  }, []);

  const load = useCallback(() => {
    const gen = ++generation.current;
    setItems(null);
    setLoadError(null);
    setActionError(null);
    setLoadingMore(false);
    fetchNotifications({ limit: NOTIFICATIONS_LIMIT_DEFAULT })
      .then((p) => {
        if (gen !== generation.current) return;
        setItems(p.notifications);
        setUnread(p.unread);
        setCursor(p.next_cursor);
      })
      .catch((err) => {
        if (gen !== generation.current) return;
        setLoadError(toProblem(err));
      });
  }, [setUnread]);

  useEffect(() => {
    document.title = `${SITE_DISPLAY_NAME} — Notifications`;
    load();
  }, [load]);

  function retry(): void {
    setNotice(null);
    load();
  }

  async function loadMore(): Promise<void> {
    if (!cursor || loadingMore || items === null) return;
    const gen = generation.current;
    setLoadingMore(true);
    setActionError(null);
    try {
      const p = await fetchNotifications({ limit: NOTIFICATIONS_LIMIT_DEFAULT, cursor });
      if (gen !== generation.current) return;
      const next = appendPage(items, p.notifications);
      const added = next.length - items.length;
      setItems(next);
      // The server count is eventually consistent: only let it raise the
      // number when this page actually brought new rows in.
      setUnread(added > 0 ? p.unread : Math.min(unreadRef.current, p.unread));
      setCursor(p.next_cursor);
    } catch (err) {
      if (gen !== generation.current) return;
      setActionError(toProblem(err, 'Could not load older notifications: '));
    } finally {
      if (gen === generation.current) setLoadingMore(false);
    }
  }

  async function markRead(n: WorkforceNotification): Promise<void> {
    if (n.read_at !== null || busy.has(n.id)) return;
    setBusy((s) => new Set(s).add(n.id));
    setActionError(null);
    setNotice(null);
    try {
      const r = await markNotificationRead(n.id);
      setItems((prev) => withRead(prev ?? [], n.id, r.read_at));
      setUnread(unreadRef.current - 1);
      announceNotificationsChanged(unreadRef.current);
    } catch (err) {
      if (err instanceof NotificationsError && err.kind === 'gone') {
        // Expired by TTL between the list read and the click.
        setItems((prev) => withoutNotification(prev ?? [], n.id));
        setUnread(unreadRef.current - 1);
        announceNotificationsChanged(unreadRef.current);
        setNotice(`"${n.title}" had already expired and was removed.`);
      } else {
        setActionError(toProblem(err, 'Could not mark the notification read: '));
      }
    } finally {
      setBusy((s) => {
        const next = new Set(s);
        next.delete(n.id);
        return next;
      });
    }
  }

  async function markAll(): Promise<void> {
    const known = unreadRef.current;
    setMarkingAll(true);
    setActionError(null);
    setNotice(null);
    try {
      const marked = await markAllNotificationsRead();
      setUnread(0);
      announceNotificationsChanged(0);
      if (marked > known) {
        // Rows arrived after this page loaded and were marked with the rest —
        // reload so the operator sees them (with their server read_at).
        load();
        const extra = marked - known;
        setNotice(`${plural(extra, 'new notification', 'new notifications')} arrived and ${extra === 1 ? 'was' : 'were'} also marked read.`);
      } else {
        // read-all returns no per-row timestamp; the click time stands in.
        setItems((prev) => withAllRead(prev ?? [], new Date().toISOString()));
      }
    } catch (err) {
      setActionError(toProblem(err, 'Could not mark all notifications read: '));
    } finally {
      setMarkingAll(false);
    }
  }

  const visible = items ? filterNotifications(items, { severity, unreadOnly }) : [];
  const filtered = severity !== 'all' || unreadOnly;

  return (
    <WorkforceLayout>
      <div className="max-w-[880px] mx-auto">
        <header className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 mb-5 sm:mb-6">
          <div className="min-w-0">
            <div className="font-wfmono text-[10px] uppercase tracking-[0.18em] text-wf-on-surface-variant">Inbox</div>
            <h1 className="font-headline font-black tracking-tight text-2xl sm:text-3xl text-wf-on-surface">
              Notifications
            </h1>
            <p className="mt-1 text-sm text-wf-on-surface-variant max-w-prose leading-relaxed">
              Failures and signals from the workforce — a cadence run that threw, a queue that stalled.
            </p>
          </div>
          {items !== null && items.length > 0 && (
            <div className="flex items-center gap-3 shrink-0">
              <span aria-live="polite" className="font-wfmono text-[10px] uppercase tracking-[0.14em] text-wf-on-surface-variant">
                {unread} unread
              </span>
              <button
                type="button"
                onClick={() => void markAll()}
                disabled={markingAll || unread === 0}
                className="h-9 px-4 rounded-wf-sm bg-wf-primary text-wf-on-primary font-medium text-sm hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {markingAll ? 'Marking…' : 'Mark all read'}
              </button>
            </div>
          )}
        </header>

        {notice && (
          <div role="status" className="mb-4 border border-wf-outline-variant rounded-wf-md bg-wf-surface-container p-3 text-sm text-wf-on-surface">
            {notice}
          </div>
        )}

        {loadError ? (
          <ErrorPanel problem={loadError} onRetry={retry} />
        ) : items === null ? (
          <NotificationListSkeleton />
        ) : (
          <>
            {items.length > 0 && (
              <div className="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label="Filter notifications">
                {FILTERS.map((f) => (
                  <Chip key={f.value} pressed={severity === f.value} onClick={() => setSeverity(f.value)}>
                    {f.label}
                  </Chip>
                ))}
                <span className="mx-1 h-4 border-l border-wf-outline-variant" aria-hidden />
                <Chip pressed={unreadOnly} onClick={() => setUnreadOnly((v) => !v)}>
                  Unread only
                </Chip>
              </div>
            )}

            {actionError && (
              <div
                role="alert"
                className="mb-4 border border-wf-throwing rounded-wf-md bg-wf-surface-container-lo p-3 text-sm text-wf-throwing flex flex-wrap items-center justify-between gap-3"
              >
                <span className="min-w-0 break-words">{actionError.message}</span>
                {actionError.auth && <SignInButton />}
              </div>
            )}

            {items.length === 0 ? (
              <EmptyNote title="No notifications">
                The workforce has not raised anything. Failures and stalls will appear here as they happen.
              </EmptyNote>
            ) : visible.length === 0 ? (
              <EmptyNote title="Nothing matches these filters">
                None of the {items.length} loaded notifications match.
                {cursor ? ' Older ones may — load more below.' : ''}
              </EmptyNote>
            ) : (
              <ul className="space-y-3" aria-label={filtered ? 'Filtered notifications' : 'Notifications'}>
                {visible.map((n) => (
                  <li key={n.id}>
                    <NotificationRow n={n} busy={busy.has(n.id)} onMarkRead={() => void markRead(n)} />
                  </li>
                ))}
              </ul>
            )}

            {cursor && (
              <div className="mt-4 flex justify-center">
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                  className="font-wfmono text-[10px] uppercase tracking-[0.12em] px-3 py-1.5 rounded-full border border-wf-outline-variant text-wf-on-surface-variant hover:bg-wf-surface-container disabled:opacity-60"
                >
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </WorkforceLayout>
  );
}

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`font-wfmono text-[10px] uppercase tracking-[0.12em] px-2.5 py-1 rounded-full border ${
        pressed
          ? 'bg-wf-primary text-wf-on-primary border-wf-primary'
          : 'border-wf-outline-variant text-wf-on-surface-variant hover:bg-wf-surface-container'
      }`}
    >
      {children}
    </button>
  );
}

/** Re-runs the console's Hosted-UI sign-in (lib/auth), returning here. */
function SignInButton() {
  const { pathname, search } = useLocation();
  return (
    <button
      type="button"
      onClick={() => void signIn(`${pathname}${search}`)}
      className="h-9 px-4 rounded-wf-sm bg-wf-primary text-wf-on-primary font-medium text-sm hover:opacity-90 shrink-0"
    >
      Sign in again
    </button>
  );
}

function NotificationRow({ n, busy, onMarkRead }: { n: WorkforceNotification; busy: boolean; onMarkRead: () => void }) {
  const sev = SEVERITY_META[n.severity];
  const isUnread = n.read_at === null;
  const rel = relativeTime(n.created_at);
  const abs = `${fmtUtc(n.created_at, 16).replace('T', ' ')} UTC`;
  const link = n.link ? classifyLink(n.link) : null;
  const titleId = `notification-${n.id}-title`;

  return (
    <article
      aria-labelledby={titleId}
      className={`border border-wf-outline-variant border-l-4 rounded-wf-md p-4 sm:p-5 ${
        isUnread ? `${sev.rail} bg-wf-surface-container-lo` : 'border-l-wf-outline-variant bg-wf-surface'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex items-center gap-2 flex-wrap" aria-hidden>
          <span className={`inline-flex items-center gap-1.5 font-wfmono text-[10px] uppercase tracking-[0.14em] ${sev.text}`}>
            <span className={`inline-block w-2 h-2 rounded-full ${sev.dot}`} />
            {sev.label}
          </span>
          {isUnread && (
            <span className="font-wfmono text-[9px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded-full bg-wf-primary text-wf-on-primary">
              Unread
            </span>
          )}
        </div>
        <time
          dateTime={n.created_at}
          title={abs}
          className="shrink-0 font-wfmono text-[10px] text-wf-on-surface-variant text-right"
        >
          {rel ? (
            <>
              {rel}
              <span className="hidden sm:inline"> · {abs}</span>
            </>
          ) : (
            abs
          )}
        </time>
      </div>

      <h2
        id={titleId}
        className={`mt-1.5 font-headline text-base sm:text-lg leading-snug ${
          isUnread ? 'font-bold text-wf-on-surface' : 'font-semibold text-wf-on-surface-variant'
        }`}
      >
        <span className="sr-only">
          {sev.label}
          {isUnread ? ', unread' : ''}:{' '}
        </span>
        {n.title}
      </h2>
      {n.body && (
        <p className="mt-1 text-[13px] text-wf-on-surface-variant leading-relaxed whitespace-pre-line break-words">
          {n.body}
        </p>
      )}

      <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
        <dl className="flex items-center gap-x-3 gap-y-1 flex-wrap font-wfmono text-[10px] text-wf-on-surface-variant">
          <div className="flex gap-1">
            <dt className="uppercase tracking-[0.12em]">Source</dt>
            <dd className="text-wf-on-surface">{n.source}</dd>
          </div>
          {n.agent_slug && (
            <div className="flex gap-1">
              <dt className="uppercase tracking-[0.12em]">Agent</dt>
              <dd>
                <Link
                  to={`/agents/${encodeURIComponent(n.agent_slug)}`}
                  className="text-wf-primary underline underline-offset-2 hover:opacity-80"
                >
                  {n.agent_slug}
                </Link>
              </dd>
            </div>
          )}
          {link && (
            <div className="flex gap-1 min-w-0">
              <dt className="uppercase tracking-[0.12em]">Link</dt>
              <dd className="min-w-0 truncate max-w-[22rem]">
                {link.kind === 'internal' ? (
                  <Link to={link.to} className="text-wf-primary underline underline-offset-2 hover:opacity-80">
                    {link.to}
                  </Link>
                ) : link.kind === 'external' ? (
                  <a
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-wf-primary underline underline-offset-2 hover:opacity-80"
                  >
                    {link.href}
                  </a>
                ) : (
                  <span>{link.text}</span>
                )}
              </dd>
            </div>
          )}
        </dl>
        {isUnread && (
          <button
            type="button"
            onClick={onMarkRead}
            disabled={busy}
            aria-label={`Mark read: ${n.title}`}
            className="font-wfmono text-[10px] uppercase tracking-[0.12em] px-2.5 py-1 rounded-full border border-wf-outline-variant text-wf-on-surface-variant hover:bg-wf-surface-container disabled:opacity-60"
          >
            {busy ? 'Marking…' : 'Mark read'}
          </button>
        )}
      </div>
    </article>
  );
}

function ErrorPanel({ problem, onRetry }: { problem: Problem; onRetry: () => void }) {
  return (
    <div role="alert" className="border-2 border-wf-throwing bg-wf-surface-container-lo rounded-wf-md p-5 sm:p-6">
      <div className="font-wfmono text-[10px] uppercase tracking-[0.18em] text-wf-throwing">
        {problem.auth ? 'Session expired' : 'Notifications unavailable'}
      </div>
      <div className="mt-1 font-headline font-bold text-lg text-wf-on-surface">Could not load notifications</div>
      <p className="mt-1.5 text-sm text-wf-on-surface-variant leading-relaxed max-w-prose">
        {problem.auth
          ? 'Your operator session has expired, so the inbox cannot be read. Sign in again to see it.'
          : 'The inbox is not empty — it could not be read. Failures may be going unseen until this is fixed.'}
      </p>
      <pre className="mt-3 p-3 rounded-wf-sm bg-wf-surface-container text-[12px] text-wf-on-surface whitespace-pre-wrap break-words font-wfmono">
        {problem.message}
      </pre>
      <div className="mt-4 flex flex-wrap gap-2">
        {problem.auth && <SignInButton />}
        <button
          type="button"
          onClick={onRetry}
          className={`h-9 px-4 rounded-wf-sm font-medium text-sm ${
            problem.auth
              ? 'border border-wf-outline-variant text-wf-on-surface hover:bg-wf-surface-container'
              : 'bg-wf-primary text-wf-on-primary hover:opacity-90'
          }`}
        >
          Retry
        </button>
      </div>
    </div>
  );
}

function EmptyNote({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="border border-wf-outline-variant bg-wf-surface-container-lo rounded-wf-md p-5 sm:p-6">
      <div className="font-headline font-bold text-wf-on-surface">{title}</div>
      <p className="mt-1.5 text-sm text-wf-on-surface-variant leading-relaxed max-w-prose">{children}</p>
    </div>
  );
}

function NotificationListSkeleton() {
  return (
    <LoadingRegion label="Loading notifications">
      <div className="space-y-3">
        {Array.from({ length: 3 }, (_, i) => (
          <div key={i} className="border border-wf-outline-variant bg-wf-surface-container-lo rounded-wf-md p-4 sm:p-5">
            <div className="flex items-center justify-between gap-3">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-3 w-32" />
            </div>
            <Skeleton className="mt-3 h-4 w-3/5" />
            <SkeletonText lines={2} className="mt-3" />
          </div>
        ))}
      </div>
    </LoadingRegion>
  );
}
