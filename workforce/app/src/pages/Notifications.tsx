// /notifications — the operator's attention inbox: a cadence run that
// threw, the podcast queue stalling, anything the workforce wants a human
// to see. Newest first, filterable by severity and unread state, with
// per-row and bulk "mark read".
//
// Data comes from the agents-api `/notifications` routes via
// lib/notifications.ts (SigV4, like the console's other operator calls).
// C-4: a failed read — including a 404 while the route is not deployed —
// renders a loud error panel, never an empty inbox. "No notifications"
// only ever means the API answered with zero rows.

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import WorkforceLayout from '../components/WorkforceLayout';
import { LoadingRegion, Skeleton, SkeletonText } from '../components/Skeleton';
import { fmtUtc } from '../lib/datetime';
import {
  NOTIFICATIONS_LIMIT_DEFAULT,
  SEVERITIES,
  announceNotificationsChanged,
  appendPage,
  classifyLink,
  fetchNotifications,
  filterNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  relativeTime,
  withAllRead,
  withRead,
  type NotificationSeverity,
  type SeverityFilter,
  type WorkforceNotification,
} from '../lib/notifications';
import { SITE_DISPLAY_NAME } from '../config/site';

const SEVERITY_META: Record<NotificationSeverity, { label: string; dot: string; text: string; rail: string }> = {
  error: { label: 'Error', dot: 'bg-wf-throwing', text: 'text-wf-throwing', rail: 'border-l-wf-throwing' },
  warning: { label: 'Warning', dot: 'bg-wf-paused', text: 'text-wf-paused', rail: 'border-l-wf-paused' },
  info: { label: 'Info', dot: 'bg-wf-secondary', text: 'text-wf-secondary', rail: 'border-l-wf-secondary' },
};

const FILTERS: { value: SeverityFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  ...SEVERITIES.map((s) => ({ value: s, label: SEVERITY_META[s].label })),
];

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function Notifications() {
  const [items, setItems] = useState<WorkforceNotification[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [markingAll, setMarkingAll] = useState(false);
  const [severity, setSeverity] = useState<SeverityFilter>('all');
  const [unreadOnly, setUnreadOnly] = useState(false);

  const load = useCallback(() => {
    setItems(null);
    setLoadError(null);
    setActionError(null);
    fetchNotifications({ limit: NOTIFICATIONS_LIMIT_DEFAULT })
      .then((p) => {
        setItems(p.notifications);
        setUnread(p.unread);
        setCursor(p.next_cursor);
      })
      .catch((err) => setLoadError(errMsg(err)));
  }, []);

  useEffect(() => {
    document.title = `${SITE_DISPLAY_NAME} — Notifications`;
    load();
  }, [load]);

  async function loadMore(): Promise<void> {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    setActionError(null);
    try {
      const p = await fetchNotifications({ limit: NOTIFICATIONS_LIMIT_DEFAULT, cursor });
      setItems((prev) => appendPage(prev ?? [], p.notifications));
      setUnread(p.unread);
      setCursor(p.next_cursor);
    } catch (err) {
      setActionError(`Could not load older notifications: ${errMsg(err)}`);
    } finally {
      setLoadingMore(false);
    }
  }

  async function markRead(id: string): Promise<void> {
    setBusy((s) => new Set(s).add(id));
    setActionError(null);
    try {
      const r = await markNotificationRead(id);
      setItems((prev) => withRead(prev ?? [], id, r.read_at));
      setUnread((u) => Math.max(0, u - 1));
      announceNotificationsChanged();
    } catch (err) {
      setActionError(`Could not mark the notification read: ${errMsg(err)}`);
    } finally {
      setBusy((s) => {
        const n = new Set(s);
        n.delete(id);
        return n;
      });
    }
  }

  async function markAll(): Promise<void> {
    setMarkingAll(true);
    setActionError(null);
    try {
      await markAllNotificationsRead();
      setItems((prev) => withAllRead(prev ?? [], new Date().toISOString()));
      setUnread(0);
      announceNotificationsChanged();
    } catch (err) {
      setActionError(`Could not mark all notifications read: ${errMsg(err)}`);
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

        {loadError ? (
          <ErrorPanel message={loadError} onRetry={load} />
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
                className="mb-4 border border-wf-throwing rounded-wf-md bg-wf-surface-container-lo p-3 text-sm text-wf-throwing"
              >
                {actionError}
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
                    <NotificationRow n={n} busy={busy.has(n.id)} onMarkRead={() => void markRead(n.id)} />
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
          ? 'bg-wf-secondary text-wf-on-primary border-wf-secondary'
          : 'border-wf-outline-variant text-wf-on-surface-variant hover:bg-wf-surface-container'
      }`}
    >
      {children}
    </button>
  );
}

function NotificationRow({ n, busy, onMarkRead }: { n: WorkforceNotification; busy: boolean; onMarkRead: () => void }) {
  const sev = SEVERITY_META[n.severity];
  const isUnread = n.read_at === null;
  const rel = relativeTime(n.created_at);
  const abs = fmtUtc(n.created_at, 16).replace('T', ' ');
  const link = n.link ? classifyLink(n.link) : null;

  return (
    <article
      aria-label={`${sev.label}${isUnread ? ', unread' : ''}: ${n.title}`}
      className={`border border-wf-outline-variant border-l-4 rounded-wf-md p-4 sm:p-5 ${
        isUnread ? `${sev.rail} bg-wf-surface-container-lo` : 'border-l-wf-outline-variant bg-wf-surface'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex items-center gap-2 flex-wrap">
          <span className={`inline-flex items-center gap-1.5 font-wfmono text-[10px] uppercase tracking-[0.14em] ${sev.text}`}>
            <span className={`inline-block w-2 h-2 rounded-full ${sev.dot}`} aria-hidden />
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
          title={`${abs} UTC`}
          className="shrink-0 font-wfmono text-[10px] text-wf-on-surface-variant text-right"
        >
          {rel && <span>{rel} · </span>}
          <span>{abs} UTC</span>
        </time>
      </div>

      <h2
        className={`mt-1.5 font-headline text-base sm:text-lg leading-snug text-wf-on-surface ${
          isUnread ? 'font-bold' : 'font-semibold text-wf-on-surface-variant'
        }`}
      >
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

function ErrorPanel({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="border-2 border-wf-throwing bg-wf-surface-container-lo rounded-wf-md p-5 sm:p-6">
      <div className="font-wfmono text-[10px] uppercase tracking-[0.18em] text-wf-throwing">Notifications unavailable</div>
      <div className="mt-1 font-headline font-bold text-lg text-wf-on-surface">Could not load notifications</div>
      <p className="mt-1.5 text-sm text-wf-on-surface-variant leading-relaxed max-w-prose">
        The inbox is not empty — it could not be read. Failures may be going unseen until this is fixed.
      </p>
      <pre className="mt-3 p-3 rounded-wf-sm bg-wf-surface-container text-[12px] text-wf-on-surface whitespace-pre-wrap break-words font-wfmono">
        {message}
      </pre>
      <button
        type="button"
        onClick={onRetry}
        className="mt-4 h-9 px-4 rounded-wf-sm bg-wf-primary text-wf-on-primary font-medium text-sm hover:opacity-90"
      >
        Retry
      </button>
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
