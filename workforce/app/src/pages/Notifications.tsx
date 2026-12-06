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
// State lives in one reducer (lib/notifications `inboxReducer`): every async
// result is applied there, tagged with the load generation it started under,
// so stale results are dropped instead of overwriting newer state. The
// unread count is the server's per full load, then the page's own confirmed
// actions; each change is published to the bell. A write whose outcome is
// unknown (timeout, network, 5xx) reloads rather than guessing.

import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import WorkforceLayout from '../components/WorkforceLayout';
import { LoadingRegion, Skeleton, SkeletonText } from '../components/Skeleton';
import { fmtUtc } from '../lib/datetime';
import { signIn } from '../lib/auth';
import {
  INBOX_INITIAL,
  NOTIFICATIONS_LIMIT_DEFAULT,
  NotificationsError,
  SEVERITIES,
  announceNotificationsChanged,
  classifyLink,
  countUnread,
  fetchNotifications,
  filterNotifications,
  inboxReducer,
  isAuthError,
  markAllNotificationsRead,
  markNotificationRead,
  outcomeUnknown,
  relativeTime,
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
  const [state, dispatch] = useReducer(inboxReducer, INBOX_INITIAL);
  // Latest committed state for click handlers (generation, known unread).
  const stateRef = useRef(state);
  stateRef.current = state;
  const genCounter = useRef(0);

  const [actionError, setActionError] = useState<Problem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingMoreGen, setLoadingMoreGen] = useState<number | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [markingAll, setMarkingAll] = useState(false);
  const [severity, setSeverity] = useState<SeverityFilter>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);

  /** Start a full load under a new generation. Every in-flight result from
   *  an older generation is dropped by the reducer. */
  const load = useCallback((opts: { afterReadAll?: boolean } = {}) => {
    const gen = ++genCounter.current;
    dispatch({ type: 'load', gen });
    setActionError(null);
    fetchNotifications({ limit: NOTIFICATIONS_LIMIT_DEFAULT }).then(
      (page) =>
        dispatch({
          type: 'loaded',
          gen,
          page,
          // After a confirmed read-all, rows read before it are read; only
          // what arrived since (at the top) can be unread — the index count
          // may still report the pre-read-all number.
          ...(opts.afterReadAll ? { unreadOverride: countUnread(page.notifications) } : {}),
        }),
      (error: unknown) => dispatch({ type: 'loadFailed', gen, error }),
    );
  }, []);

  useEffect(() => {
    document.title = `${SITE_DISPLAY_NAME} — Notifications`;
    load();
  }, [load]);

  // The bell follows the page: every fresh load and every confirmed local
  // change publishes the page's count (which also supersedes any bell read
  // already in flight).
  useEffect(() => {
    if (state.status === 'ready') announceNotificationsChanged(state.unread);
  }, [state.status, state.gen, state.unread]);

  function retry(): void {
    setNotice(null);
    load();
  }

  /** A write failed in a way that leaves its effect unknown: don't pretend
   *  nothing happened — reload and say so. */
  function reloadAfterUnknown(what: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    load();
    setNotice(`Could not confirm whether ${what} (${message}). The list was reloaded to show the current state.`);
  }

  async function loadMore(): Promise<void> {
    const { gen, cursor, status } = stateRef.current;
    if (!cursor || status !== 'ready' || loadingMoreGen === gen) return;
    setLoadingMoreGen(gen);
    setActionError(null);
    try {
      const page = await fetchNotifications({ limit: NOTIFICATIONS_LIMIT_DEFAULT, cursor });
      dispatch({ type: 'more', gen, page });
    } catch (err) {
      if (gen === stateRef.current.gen) setActionError(toProblem(err, 'Could not load older notifications: '));
    } finally {
      setLoadingMoreGen((g) => (g === gen ? null : g));
    }
  }

  async function markRead(n: WorkforceNotification): Promise<void> {
    const { gen, items } = stateRef.current;
    const row = items.find((x) => x.id === n.id);
    if (!row || row.read_at !== null || busy.has(n.id)) return;
    setBusy((s) => new Set(s).add(n.id));
    setActionError(null);
    setNotice(null);
    try {
      const r = await markNotificationRead(n.id);
      dispatch({ type: 'read', gen, id: n.id, readAt: r.read_at });
    } catch (err) {
      if (gen !== stateRef.current.gen) return;
      if (err instanceof NotificationsError && err.kind === 'gone') {
        // Expired by TTL between the list read and the click.
        dispatch({ type: 'gone', gen, id: n.id });
        setNotice(`"${n.title}" had already expired and was removed.`);
      } else if (outcomeUnknown(err)) {
        reloadAfterUnknown(`"${n.title}" was marked read`, err);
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
    const { gen, unread: known } = stateRef.current;
    setMarkingAll(true);
    setActionError(null);
    setNotice(null);
    try {
      const marked = await markAllNotificationsRead();
      if (marked > known || gen !== stateRef.current.gen) {
        // Rows arrived after this page loaded and were marked with the rest
        // (or the list was reloaded meanwhile) — reload so the operator sees
        // them, with their server read_at.
        load({ afterReadAll: true });
        if (marked > known) {
          const extra = marked - known;
          setNotice(
            `${plural(extra, 'new notification', 'new notifications')} arrived and ${extra === 1 ? 'was' : 'were'} also marked read.`,
          );
        }
      } else {
        // read-all returns no per-row timestamp; the click time stands in.
        dispatch({ type: 'allRead', gen, readAt: new Date().toISOString() });
      }
    } catch (err) {
      if (outcomeUnknown(err)) reloadAfterUnknown('all notifications were marked read', err);
      else setActionError(toProblem(err, 'Could not mark all notifications read: '));
    } finally {
      setMarkingAll(false);
    }
  }

  const { items, unread, cursor } = state;
  const ready = state.status === 'ready';
  const visible = ready ? filterNotifications(items, { severity, unreadOnly }) : [];
  const filtered = severity !== 'all' || unreadOnly;
  const caughtUp = unreadOnly && severity === 'all' && visible.length === 0 && (unread === 0 || !cursor);
  const loadingMore = loadingMoreGen === state.gen;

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
          {ready && items.length > 0 && (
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

        {state.status === 'error' ? (
          <ErrorPanel problem={toProblem(state.error)} onRetry={retry} />
        ) : !ready ? (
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
            ) : caughtUp ? (
              <EmptyNote title="All caught up — no unread notifications">
                <button
                  type="button"
                  onClick={() => setUnreadOnly(false)}
                  className="mt-1 font-wfmono text-[10px] uppercase tracking-[0.12em] px-3 py-1.5 rounded-full border border-wf-outline-variant text-wf-on-surface-variant hover:bg-wf-surface-container"
                >
                  Show all notifications
                </button>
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
            <span className="font-wfmono text-[9px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded-full border border-wf-primary text-wf-primary">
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
                  <Link to={link.to} title={link.to} className="text-wf-primary underline underline-offset-2 hover:opacity-80">
                    {link.to}
                  </Link>
                ) : link.kind === 'external' ? (
                  <a
                    href={link.href}
                    title={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-wf-primary underline underline-offset-2 hover:opacity-80"
                  >
                    {link.href}
                  </a>
                ) : (
                  <span title={link.text}>{link.text}</span>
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
