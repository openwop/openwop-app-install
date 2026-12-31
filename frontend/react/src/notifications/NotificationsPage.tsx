/**
 * `/inbox` — full-page notification surface. Subsumes the original
 * HitlInboxPage: notifications of type `openwop-app.workflow.approval-needed` /
 * `workflow.input_needed` render the inline approval form (so the
 * /inbox page itself is the action surface), while other notification
 * types render as a row with a deep-link.
 *
 * The bell + drawer cover the "glance" use case from anywhere in the
 * app; this page is the "sit down and clear the queue" surface.
 */

import { Button } from '../ui/Button.js';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { confirm } from '../ui/confirm.js';
import { neighbourOf } from './inboxFocus.js';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/useAuth.js';
import { useBackendSession } from '../auth/backendSession.js';
import { openHeaderSignIn, rememberReturn, takeReturn } from '../auth/signInReturn.js';
import { scrollBehavior } from '../ui/motion.js';
import { useNotificationStore } from './notificationStore.js';
import { PageHeader } from '../ui/PageHeader.js';
import { StateCard } from '../ui/StateCard.js';
import { Notice } from '../ui/Notice.js';
import { Menu, type MenuEntry } from '../ui/Menu.js';
import { KeyFigureBand, type KeyFigureItem } from '../ui/KeyFigure.js';
import {
  CheckSquareIcon,
  ScaleIcon,
  InboxIcon,
  MoreHorizontalIcon,
  CheckIcon,
  RotateCwIcon,
} from '../ui/icons/index.js';
import { listOpenInterrupts, type OpenInterrupt } from '../client/interruptsClient.js';
import { ApiError } from '../client/requestJson.js';
import { RenderInterrupt } from '../interrupts/RenderInterrupt.js';
import { NeedsYouInbox } from './NeedsYouInbox.js';
import { DelegationSection } from './DelegationSection.js';
import { TeamsDeliverySection } from './TeamsDeliverySection.js';
import { relativeLabel } from './relativeLabel.js';
import { priorityChip } from './priorityChip.js';
import { formatDateTime } from '../i18n/format.js';
import type { Notification } from './types.js';
import { isActionNeeded as isActionNeededFor, subjectProjectId } from './types.js';
import { archiveResolvedNotifications, requestResolutionOf } from './requestResolution.js';
import type { RequestResolutionState } from './requestResolution.js';
import { SubjectChip } from './SubjectChip.js';
import { snoozedUntil } from './preferences.js';
import { SNOOZE_CHOICES, snoozeUntil, type SnoozeChoice } from './snooze.js';
import { askerOf, groupCards, isOpenRequest, reasonOf } from './inboxCards.js';
import { featureActionNeededTypes } from '../features/registry.js';
import { listProjects } from '../features/projects/projectsClient.js';
import { notificationTypeIcon } from './notificationIcons.js';
import { actionLabelKeyFor, isSafeActionUrl } from './actionLabels.js';
import {
  parseInboxDeepLink,
  matchesInboxDeepLink,
  canonicalInboxTabFor,
  inboxTabShows,
  type InboxTab,
} from './notificationDeepLink.js';

/** ADR 1109 D5 — the host's action-needed types plus every composed feature's. */
const FEATURE_ACTION_TYPES = featureActionNeededTypes();
const isActionNeeded = (n: Notification): boolean => isActionNeededFor(n, FEATURE_ACTION_TYPES);
/** ADR 1125 D3 — an open request cannot be archived or deleted from the inbox. */
const isOpen = (n: Notification): boolean => isOpenRequest(n, FEATURE_ACTION_TYPES);

/** ADR 1114 — the chip a finished request shows in place of its type and priority. */
const RESOLUTION_KEYS: Record<RequestResolutionState, string> = {
  approved: 'endApproved',
  rejected: 'endRejected',
  'changes-requested': 'endChanges',
  'timed-out': 'endTimedOut',
  answered: 'endAnswered',
  'run-ended': 'endRunEnded',
  // #5922 — an idle chat's old item: it was never waiting on anyone.
  withdrawn: 'endRunEnded',
  // ADR 1124 — the run was removed while the request was open.
  'run-deleted': 'endRunDeleted',
};

type Tab = InboxTab;

const SNOOZE_KEYS: Record<SnoozeChoice, string> = { hours: 'snoozeHours', tomorrow: 'snoozeTomorrow', nextWeek: 'snoozeNextWeek' };
/** `setTimeout` overflows past this and fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** ADR 1125 D4 — the endings that are someone's decision. */
const DECISION_STATES: ReadonlySet<RequestResolutionState> = new Set<RequestResolutionState>(['approved', 'rejected', 'changes-requested', 'answered']);

/** Tab → i18n key. Resolved via the page's `t()` so the strip stays localized. */

function focusCard(id: string): void {
  requestAnimationFrame(() => {
    (document.querySelector(`[data-notification-id="${escAttr(id)}"]`) as HTMLElement | null)?.focus();
  });
}
/** Attribute-selector escape that survives environments without `CSS.escape`
 *  (jsdom). Inside a double-quoted attribute selector only `"` and `\` need
 *  escaping. */
function escAttr(v: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : v.replace(/["\\]/g, '\\$&');
}

const TAB_LABEL_KEYS: Record<Tab, string> = {
  'needs-you': 'tabNeedsYou',
  'updates':   'tabUpdates',
  'archived':  'tabPageArchived',
};

/** Map a notification type to its scanning glyph. Unknown (open-wire) types
 *  fall through to the neutral InfoIcon so new BE types render forward-compat. */
const typeIcon = notificationTypeIcon; // the ONE shared type→icon map (DL-UX-4)


export function NotificationsPage(): JSX.Element {
  const { t } = useTranslation('notifications');
  const notifications = useNotificationStore((s) => s.notifications);
  const connectionStatus = useNotificationStore((s) => s.connectionStatus);
  const unreadCount = useNotificationStore((s) => s.unreadCount);
  const refresh = useNotificationStore((s) => s.refresh);
  const archive = useNotificationStore((s) => s.archive);
  const deleteN = useNotificationStore((s) => s.delete);
  const markAllRead = useNotificationStore((s) => s.markAllRead);
  const archiveRead = useNotificationStore((s) => s.archiveRead);
  const markRead = useNotificationStore((s) => s.markRead);
  const markAsRead = useNotificationStore((s) => s.markAsRead);
  const markAsUnread = useNotificationStore((s) => s.markAsUnread);
  const error = useNotificationStore((s) => s.error);
  const loading = useNotificationStore((s) => s.loading);
  const preferences = useNotificationStore((s) => s.preferences);
  const snooze = useNotificationStore((s) => s.snooze);

  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>('needs-you');
  // ADR 1125 D4 (issue 5909) — the approval queue reports its own item count, so the
  // Needs-you count is the cards that tab shows: open requests plus the queue.
  const [queueCount, setQueueCount] = useState(0);
  const [queueFailed, setQueueFailed] = useState(false);
  const { search } = useLocation();

  useEffect(() => { void refresh(); }, [refresh]);

  // Deep-link target (ADR 0336 Rec Phase 3): resolve ?notification=/?approval=
  // against the FULL list (not the current tab's filter) so the row is findable
  // even when it lives under a different tab.
  const deepLink = useMemo(() => parseInboxDeepLink(search), [search]);
  // ADR 1120 — a Review link opened while signed out: offer sign-in, then come back
  // to this exact URL (the same remembered return the store uses).
  const { user } = useAuth();
  const backendUser = useBackendSession().user;
  const signedIn = Boolean(user || backendUser);
  const hasDeepLink = Boolean(deepLink.notificationId || deepLink.approvalId);
  useEffect(() => {
    if (!signedIn) return;
    const url = takeReturn();
    if (url && url !== `${window.location.pathname}${window.location.search}`) navigate(url);
  }, [signedIn, navigate]);
  const signInToReview = useCallback(() => {
    rememberReturn(`${window.location.pathname}${window.location.search}`);
    if (!openHeaderSignIn()) takeReturn();
  }, []);
  const target = useMemo<Notification | null>(() => {
    if (!deepLink.notificationId && !deepLink.approvalId) return null;
    return notifications.find((n) => matchesInboxDeepLink(n, deepLink)) ?? null;
  }, [notifications, deepLink]);
  // ADR 0862 — when the approval's own CARD took focus (it shows the fields and the
  // decide buttons), the notification row must not steal it back.
  const [approvalCardFocused, setApprovalCardFocused] = useState(false);
  const onApprovalFocused = useCallback(() => setApprovalCardFocused(true), []);
  const focusId = approvalCardFocused ? '' : target?.notificationId ?? '';

  // One-shot (per resolved target): if the target isn't visible under the
  // current tab, switch to the tab that shows it — else the deep-link would
  // land on a page where its card is filtered out. The ref-guard lets the user
  // freely change tabs afterward without the effect yanking them back.
  const autoTabbedFor = useRef('');
  useEffect(() => {
    if (!target || autoTabbedFor.current === target.notificationId) return;
    autoTabbedFor.current = target.notificationId;
    setTab((cur) => (inboxTabShows(cur, target, FEATURE_ACTION_TYPES) ? cur : canonicalInboxTabFor(target, FEATURE_ACTION_TYPES)));
  }, [target]);
  const focusRef = useRef<HTMLDivElement | null>(null);
  // IB-G1 — every notification carries a `priority` ('low'|'normal'|'high'|
  // 'urgent') and the page never used it. On a busy queue "what is actually
  // urgent" is the question the inbox exists to answer, so narrow to the top
  // two bands. Applied WITHIN the active tab, never across it — the tab is the
  // primary axis and its counts must keep meaning what they say.
  const [urgentOnly, setUrgentOnly] = useState(false);
  // R2 IB-R2-1 (promotes round-1's IB-G3) — the converged triage grammar 4 of
  // 6 leaders ship: j/k (or arrows) move a cursor, e archives it, u toggles
  // read, Enter opens its action URL (buttons keep Enter; overlays disarm the
  // whole grammar). Tracked by id (not index) so the cursor
  // survives list mutations; text inputs and Space-on-button stay untouched
  // (the shared-deck key-guard lesson).
  const [cursorId, setCursorId] = useState<string | null>(null);

  // ADR 1384 — a request this person put off leaves Needs you and its count, and comes back
  // by itself: `now` moves on when the next one is due.
  const [now, setNow] = useState(() => Date.now());
  const isSnoozed = useCallback((n: Notification): boolean => isActionNeeded(n) && snoozedUntil(n.notificationId, preferences, now) !== undefined, [preferences, now]);
  const snoozed = useMemo(() => notifications.filter((n) => n.status !== 'archived' && isSnoozed(n)), [notifications, isSnoozed]);
  useEffect(() => {
    const due = snoozed.map((n) => Date.parse(snoozedUntil(n.notificationId, preferences, now) ?? '')).filter((x) => !Number.isNaN(x));
    if (due.length === 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(Math.min(...due) - Date.now() + 50, 0), MAX_TIMEOUT_MS));
    return () => clearTimeout(timer);
  }, [snoozed, preferences, now]);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const snoozedOnly = tab === 'needs-you' && showSnoozed && snoozed.length > 0;
  // A link to a snoozed request still opens it.
  const snoozedTargetFor = useRef('');
  useEffect(() => {
    if (!target || snoozedTargetFor.current === target.notificationId) return;
    snoozedTargetFor.current = target.notificationId;
    if (isSnoozed(target)) setShowSnoozed(true);
  }, [target, isSnoozed]);

  const inTab = useMemo<Notification[]>(() => {
    if (tab === 'archived') return notifications.filter((n) => n.status === 'archived');
    const nonArchived = notifications.filter((n) => n.status !== 'archived');
    // ADR 1125 D4 — each row is on one tab: an open request on Needs you, news and
    // finished requests on Updates.
    if (snoozedOnly) return snoozed;
    if (tab === 'needs-you') return nonArchived.filter((n) => isActionNeeded(n) && !isSnoozed(n));
    return nonArchived.filter((n) => !isActionNeeded(n));
  }, [notifications, tab, snoozedOnly, snoozed, isSnoozed]);

  const urgentInTab = useMemo(
    () => inTab.filter((n) => n.priority === 'urgent' || n.priority === 'high').length,
    [inTab],
  );
  const filtered = useMemo<Notification[]>(
    () => (urgentOnly ? inTab.filter((n) => n.priority === 'urgent' || n.priority === 'high') : inTab),
    [inTab, urgentOnly],
  );

  // ADR 1125 D3 — identical news collapse into one card; requests never do. The
  // keyboard cursor walks what is on screen, so it reads the visible list.
  const groups = useMemo(() => groupCards(filtered, FEATURE_ACTION_TYPES), [filtered]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggleExpanded = useCallback((key: string) => setExpanded((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  }), []);
  // A deep link to a collapsed row opens its group, or the card it names is hidden.
  useEffect(() => {
    if (!target) return;
    const g = groups.find((x) => x.rest.some((r) => r.notificationId === target.notificationId));
    if (g && !expanded.has(g.key)) toggleExpanded(g.key);
  }, [target, groups, expanded, toggleExpanded]);
  const visible = useMemo(
    () => groups.flatMap((g) => (expanded.has(g.key) ? [g.head, ...g.rest] : [g.head])),
    [groups, expanded],
  );

  // Scroll + focus the matching card once it's rendered under the active tab
  // (re-runs after an auto-tab switch changes `filtered`). DL-UX-2 focus pattern.
  useEffect(() => {
    if (focusId && focusRef.current) {
      focusRef.current.scrollIntoView({ block: 'center', behavior: scrollBehavior() });
      focusRef.current.focus({ preventScroll: true });
    }
  }, [focusId, visible]);

  const filteredRef = useRef<Notification[]>([]);
  filteredRef.current = visible;
  const cursorRef = useRef<string | null>(null);
  cursorRef.current = cursorId;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      // R2 review F5 — the queue must NOT mutate under the app's own
      // overlays: with the delete-confirm dialog, the preferences modal, or
      // the bell drawer open, `e` was archiving the row BEHIND the dialog.
      if (document.querySelector('[role="dialog"]')) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const list = filteredRef.current;
      if (list.length === 0) return;
      const cur = cursorRef.current;
      const idx = cur ? list.findIndex((n) => n.notificationId === cur) : -1;
      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        setCursorId(list[Math.min(idx + 1, list.length - 1)]!.notificationId);
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        setCursorId(list[Math.max(idx - 1, 0)]!.notificationId);
      } else if (e.key === 'e' && idx >= 0) {
        // ADR 1125 D3 — an open request still waits on someone: `e` skips it.
        if (isOpen(list[idx]!)) return;
        e.preventDefault();
        // Keep the cursor USABLE after the row leaves the list (the DASH-1
        // focus lesson): move to the neighbour before archiving.
        const next = list[idx + 1] ?? list[idx - 1];
        setCursorId(next ? next.notificationId : null);
        void archive(list[idx]!.notificationId);
      } else if (e.key === 'u' && idx >= 0) {
        e.preventDefault();
        const n = list[idx]!;
        if (n.status === 'unread') void markAsRead(n.notificationId);
        else if (n.status === 'read') void markAsUnread(n.notificationId);
      } else if (e.key === 'Enter' && idx >= 0) {
        // Enter on a focused button/link must keep activating IT. (`closest`
        // is absent when the event target is `window` itself.)
        if (el && typeof el.closest === 'function' && el.closest('button, a, [role="button"]')) return;
        const n = list[idx]!;
        const href = isSafeActionUrl(n.actionUrl) ? n.actionUrl : undefined;
        if (href && href.split(/[?#]/)[0] !== window.location.pathname) {
          e.preventDefault();
          if (n.status === 'unread') void markAsRead(n.notificationId);
          navigate(href);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [archive, markAsRead, markAsUnread, navigate]);

  // Keep the cursor visible as it moves.
  useEffect(() => {
    if (!cursorId) return;
    document.querySelector(`[data-notification-id="${escAttr(cursorId)}"]`)?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
  }, [cursorId]);

  const counts = useMemo(() => {
    const nonArchived = notifications.filter((n) => n.status !== 'archived');
    const open = nonArchived.filter(isActionNeeded).length;
    return {
      'needs-you': open - snoozed.length + queueCount,
      'updates':   nonArchived.length - open,
      'archived':  notifications.filter((n) => n.status === 'archived').length,
    } satisfies Record<Tab, number>;
  }, [notifications, queueCount, snoozed]);

  const needsYouCount = counts['needs-you'];
  // The empty Needs-you state names the newest decision, when there is one.
  const lastDecision = useMemo(() => {
    let best: { n: Notification; at: string; state: RequestResolutionState } | null = null;
    for (const n of notifications) {
      const r = requestResolutionOf(n);
      // A person's decision, not a run that ended or a request that was withdrawn.
      if (!r || !DECISION_STATES.has(r.state)) continue;
      const at = r.at || n.createdAt;
      if (!best || at > best.at) best = { n, at, state: r.state };
    }
    return best;
  }, [notifications]);

  // ADR 1109 D4 — names come from the projects THIS reader can list, never from the
  // notification: a project they cannot see stays "a project", with no link.
  const wantsProjectNames = useMemo(() => notifications.some((n) => subjectProjectId(n) !== undefined), [notifications]);
  const [projectNames, setProjectNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (!wantsProjectNames) return;
    let live = true;
    listProjects()
      .then((ps) => { if (live) setProjectNames(new Map(ps.map((p) => [p.id, p.name]))); })
      .catch(() => { /* no names: the chip reads "a project" */ });
    return () => { live = false; };
  }, [wantsProjectNames]);

  // The tab strip IS the key-figure band: each count both reports and filters
  // the queue below it (DESIGN §4.5 "stats are filters"). Action-needed reads
  // amber when there's anything waiting on the human.
  const figures: KeyFigureItem[] = (['needs-you', 'updates', 'archived'] as const).map((key) => ({
    key,
    label: t(TAB_LABEL_KEYS[key]),
    value: counts[key],
    ...(key === 'needs-you' && needsYouCount > 0 ? { tone: 'attention' as const } : {}),
    glyph:
      key === 'needs-you' ? <ScaleIcon size={13} />
      : key === 'archived'    ? <InboxIcon size={13} />
      :                          <CheckSquareIcon size={13} />,
  }));

  return (
    <section data-walkthrough="inbox.page" className="page-stack">
      <PageHeader
        eyebrow={t('pageEyebrow')}
        title={t('pageTitle')}
        lede={t('pageLede')}
        actions={
          <>
            <Button variant="secondary" onClick={() => void markAllRead()} disabled={unreadCount === 0}>
              <CheckIcon size={13} /> {t('markAllRead')}
            </Button>
            <Button variant="secondary" onClick={() => void refresh()}>
              <RotateCwIcon size={13} /> {t('common:refresh')}
            </Button>
          </>
        }
      />
      {!signedIn && hasDeepLink && (
        <Notice variant="info">
          {t('deepLinkSignInBody')}{' '}
          <Button variant="secondary" onClick={signInToReview}>{t('deepLinkSignInCta')}</Button>
        </Notice>
      )}
      {/* R2 IB-SP-8/9 — localized copy (no endpoint paths), and a failed FIRST
          read must not co-render the 0/0/0 band + "all clear" below. */}
      {error && (
        <Notice
          variant="error"
          // R2 review F14 — a region that MOUNTS with its text announces
          // nothing; the opt-in `announce` makes the failure audible.
          announce={notifications.length === 0 ? t('inboxLoadFailedBody') : t('inboxActionFailedBody')}
        >
          {notifications.length === 0 ? t('inboxLoadFailedBody') : t('inboxActionFailedBody')}{' '}
          <Button variant="quiet" size="sm" onClick={() => void refresh()}>{t('common:retry')}</Button>
        </Notice>
      )}
      {/* R2 IB-SP-2 — a silent SSE drop showed a normal-looking inbox that was
          stale; the store's connectionStatus finally has a consumer. */}
      {connectionStatus === 'error' ? (
        <Notice variant="warning" announce={t('staleConnectionNotice')}>{t('staleConnectionNotice')}</Notice>
      ) : null}

      {!(error && notifications.length === 0) && <KeyFigureBand
        figures={figures}
        activeKey={tab}
        onToggle={(key) => setTab(key as Tab)}
        ariaLabel={t('filterAriaLabel')}
      />}

      {/* R3 IB-R2-2 — the scoped bulk verbs (Notion "Archive read" / the
          in-tab read sweep), offered only when they would DO something, ONE
          request each. "Mark tab read" appears only on Needs you — on Updates
          it would duplicate the header's Mark-all-read. */}
      {(() => {
        const unreadInTab = tab !== 'archived' ? inTab.filter((n) => n.status === 'unread') : [];
        // ADR 1125 D3 — "Archive read" never sweeps an open request away.
        const readRows = notifications.filter((n) => n.status === 'read');
        const keep = readRows.filter(isOpen).map((n) => n.notificationId);
        const readCount = readRows.length - keep.length;
        // ADR 1114 — offered while any request row is still in the inbox; the
        // server decides which are over (older rows carry no resolution yet).
        const hasRequests = tab !== 'archived' && notifications.some((n) => n.status !== 'archived' && Boolean(n.interruptId));
        if ((tab !== 'needs-you' || unreadInTab.length === 0) && (tab === 'archived' || readCount === 0) && !hasRequests) return null;
        return (
          <div className="action-bar u-items-center u-gap-2 u-mb-2">
            {tab === 'needs-you' && unreadInTab.length > 0 ? (
              <Button variant="quiet" size="sm" onClick={() => void markRead(unreadInTab.map((n) => n.notificationId))}>
                <CheckIcon size={13} /> {t('markTabRead', { count: unreadInTab.length })}
              </Button>
            ) : null}
            {/* tab is provably not 'archived' past the guard above */}
            {readCount > 0 ? (
              <Button variant="quiet" size="sm" onClick={() => void archiveRead(keep)}>
                <InboxIcon size={13} /> {t('archiveRead', { count: readCount })}
              </Button>
            ) : null}
            {hasRequests ? (
              <Button variant="quiet" size="sm" onClick={() => { void archiveResolvedNotifications().then(() => refresh(), (err: unknown) => useNotificationStore.setState({ error: err instanceof Error ? err.message : String(err) })); }}>
                <InboxIcon size={13} /> {t('archiveResolved')}
              </Button>
            ) : null}
          </div>
        );
      })()}

      {tab === 'needs-you' && snoozed.length > 0 ? (
        <div className="action-bar u-items-center u-gap-2 u-mb-2">
          <Button id="inbox-snoozed-toggle" variant={snoozedOnly ? 'secondary' : 'quiet'} size="sm" aria-pressed={snoozedOnly} onClick={() => setShowSnoozed(!snoozedOnly)}>
            {t('snoozedCount', { count: snoozed.length })}
          </Button>
        </div>
      ) : null}

      {/* Offered only when it would DO something — a toggle that can only ever
          show the same list is noise. */}
      {urgentInTab > 0 && urgentInTab < inTab.length ? (
        <div className="action-bar u-items-center u-gap-2 u-mb-2">
          <button
            type="button"
            className={urgentOnly ? 'chip chip--accent' : 'chip'}
            aria-pressed={urgentOnly}
            onClick={() => setUrgentOnly((v) => !v)}
          >
            {t('urgentOnly', { count: urgentInTab })}
          </button>
          <span className="u-fs-11 muted" aria-live="polite">
            {urgentOnly ? t('urgentOnlyActive', { count: filtered.length, total: inTab.length }) : ''}
          </span>
        </div>
      ) : null}

      {/* ADR 1125 D4 — the approval queue is the first section of Needs you. It stays
          mounted on every tab so its count is always in the band above. */}
      <div hidden={tab !== 'needs-you' || snoozedOnly}>
        <NeedsYouInbox onResolved={() => void refresh()} focusApprovalId={deepLink.approvalId} onApprovalFocused={onApprovalFocused} onCountChange={setQueueCount} onReadFailed={setQueueFailed} />
      </div>

      {loading && filtered.length === 0 && (
        <StateCard loading icon={<InboxIcon size={28} />} title={t('loadingInbox')} />
      )}
      {!loading && !(error && notifications.length === 0) && filtered.length === 0 && (tab !== 'needs-you' || (queueCount === 0 && !queueFailed)) && (
        tab === 'archived' ? (
          <StateCard
            icon={<InboxIcon size={28} />}
            title={t('emptyArchivedTitle')}
            body={t('emptyArchivedBody')}
            action={
              <Button variant="secondary" onClick={() => setTab('needs-you')}>
                {t('backToNeedsYou')}
              </Button>
            }
          />
        ) : tab === 'needs-you' ? (
          // ADR 1125 D4 — good news, with the last decision when there is one.
          <StateCard
            icon={<CheckSquareIcon size={28} />}
            title={t('emptyNeedsYouTitle')}
            {...(lastDecision ? { body: t('emptyNeedsYouLast', {
              decision: t(RESOLUTION_KEYS[lastDecision.state]),
              title: lastDecision.n.title,
              when: relativeLabel(lastDecision.at, t) ?? formatDateTime(lastDecision.at),
            }) } : {})}
          />
        ) : (
          <StateCard
            icon={<InboxIcon size={28} />}
            title={t('emptyUpdatesTitle')}
            body={t('emptyUpdatesBody')}
            action={
              <Link to="/workflows" className="inline-link">{t('browseWorkflows')}</Link>
            }
          />
        )
      )}

      <div className="page-enter u-grid u-gap-3 notifpage-list">
        {groups.map((g) => (
          <Fragment key={g.key}>
            {[g.head, ...(expanded.has(g.key) ? g.rest : [])].map((n) => (
              <NotificationCard
                key={n.notificationId}
                notification={n}
                projectNames={projectNames}
                snoozedUntil={isSnoozed(n) ? snoozedUntil(n.notificationId, preferences, now) : undefined}
                onSnooze={(until) => {
                  // The card leaves the list, so focus goes to its neighbour, or to the
                  // Snoozed button when it was the last one.
                  const neighbour = neighbourOf(visible, n.notificationId);
                  snooze(n.notificationId, until);
                  if (neighbour) focusCard(neighbour.notificationId);
                  else requestAnimationFrame(() => document.getElementById('inbox-snoozed-toggle')?.focus());
                }}
                active={n.notificationId === focusId}
                cursor={n.notificationId === cursorId}
                cardRef={n.notificationId === focusId ? focusRef : undefined}
                {...(n === g.head && g.rest.length > 0
                  ? { repeats: g.rest.length + 1, expanded: expanded.has(g.key), onToggleExpanded: () => toggleExpanded(g.key) }
                  : {})}
                onToggleRead={n.status === 'archived' ? undefined : () => {
                  if (n.status === 'unread') void markAsRead(n.notificationId);
                  else void markAsUnread(n.notificationId);
                }}
                onArchive={() => {
                  // R2 IB-SP-10 — the DASH-1 lesson: the card under the clicked
                  // button unmounts, dropping focus to <body>. Hand focus to the
                  // neighbouring card (which is about to shift into this slot).
                  const neighbour = neighbourOf(visible, n.notificationId);
                  void archive(n.notificationId);
                  if (neighbour) focusCard(neighbour.notificationId);
                }}
                onDelete={() => { void confirm({ title: t('deleteConfirm'), danger: true, confirmLabel: t('common:delete') }).then((ok) => { if (ok) void deleteN(n.notificationId); }); }}
                onResolved={() => {
                  // After an interrupt is resolved, archive the notification
                  // and re-fetch — the BE may have emitted a follow-up event
                  // (e.g., next interrupt opens) we'd otherwise miss until
                  // the next SSE frame. The card leaves the list, so focus goes to its
                  // neighbour, as Archive does (WCAG 2.4.3; focus fell to <body>).
                  const neighbour = neighbourOf(visible, n.notificationId);
                  void archive(n.notificationId);
                  void refresh();
                  if (neighbour) focusCard(neighbour.notificationId);
                }}
              />
            ))}
          </Fragment>
        ))}
      </div>

      <DelegationSection />
      <TeamsDeliverySection />
    </section>
  );
}

interface NotificationCardProps {
  notification: Notification;
  /** ADR 1109 D4 — the reader's visible projects, id → name. */
  projectNames: ReadonlyMap<string, string>;
  /** ADR 1384 — when this person's snooze ends, while it lasts. */
  snoozedUntil?: string | undefined;
  /** Put the request off until then, or bring it back now (`null`). */
  onSnooze: (until: Date | null) => void;
  /** Deep-link focus target (ADR 0336 Rec Phase 3) — draws the focus ring + is
   *  the scroll anchor; the row is programmatically focused. */
  active?: boolean | undefined;
  /** R2 IB-R2-1 — the keyboard-triage cursor row. */
  cursor?: boolean | undefined;
  cardRef?: Ref<HTMLDivElement> | undefined;
  /** R2 IB-SP-12 — per-row read toggle (absent on archived rows). */
  onToggleRead?: (() => void) | undefined;
  onArchive: () => void;
  onDelete: () => void;
  onResolved: () => void;
  /** ADR 1125 D3 — on the head of collapsed news: how many identical items. */
  repeats?: number | undefined;
  expanded?: boolean | undefined;
  onToggleExpanded?: (() => void) | undefined;
}

function NotificationCard({
  notification,
  projectNames,
  snoozedUntil: until,
  onSnooze,
  active,
  cursor,
  cardRef,
  onToggleRead,
  onArchive,
  onDelete,
  onResolved,
  repeats,
  expanded,
  onToggleExpanded,
}: NotificationCardProps): JSX.Element {
  const { t } = useTranslation('notifications');
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const isUnread = notification.status === 'unread';
  // ADR 1114 — set once the host has retired this request (its step is over).
  const resolution = requestResolutionOf(notification);
  // ADR 1125 D3 — while a request waits, it cannot be archived or deleted here.
  const open = isOpen(notification);
  const asker = askerOf(notification);
  const reason = reasonOf(notification);
  const projectId = subjectProjectId(notification);
  const when = relativeLabel(notification.createdAt, t); // R2 IB-SP-7 — the ONE localized implementation
  // Prefer the entity-specific actionUrl, but never render a self-link: an
  // action-needed notification targets /inbox, which IS this page — there the
  // inline resolver below is the real affordance.
  const actionHref = isSafeActionUrl(notification.actionUrl) ? notification.actionUrl : undefined;
  const actionIsSelf = actionHref ? actionHref.split(/[?#]/)[0] === pathname : false;
  // The title already says it when the message repeats it.
  const message = notification.message.trim() && notification.message.trim() !== notification.title.trim() ? notification.message : null;
  // Housekeeping and the diagnostic live behind "…". The run link is the
  // activity log; a run that was deleted has none (ADR 1124).
  const menu: MenuEntry[] = [
    ...(onToggleRead ? [{ id: 'read', label: t(isUnread ? 'rowMarkRead' : 'rowMarkUnread'), onSelect: onToggleRead }] : []),
    // ADR 1384 — an open request can't be silenced for good, only put off.
    ...(open && notification.status !== 'archived' && !until ? SNOOZE_CHOICES.map((c) => ({ id: `snooze-${c}`, label: t(SNOOZE_KEYS[c]), onSelect: () => onSnooze(snoozeUntil(c)) })) : []),
    ...(until ? [{ id: 'unsnooze', label: t('snoozeEnd'), onSelect: () => onSnooze(null) }] : []),
    ...(!open && notification.status !== 'archived' ? [{ id: 'archive', label: t('archive'), onSelect: onArchive }] : []),
    ...(!open ? [{ id: 'delete', label: t('common:delete'), onSelect: onDelete }] : []),
    ...(notification.runId && resolution?.state !== 'run-deleted'
      ? [{ id: 'log', label: t('cardActivityLog'), onSelect: () => navigate(`/runs/${notification.runId}`) }]
      : []),
  ];
  return (
    <div
      ref={cardRef}
      data-notification-id={notification.notificationId}
      tabIndex={-1}
      aria-current={active ? 'location' : undefined}
      className={`surface-card${active ? ' is-deeplink-focus' : ''}${cursor ? ' notifpage-card--cursor' : ''}`}
    >
      <div className="u-flex u-flex-wrap u-items-center u-gap-2 u-mb-1">
        {isUnread ? <span className="notifpage-unread-dot" role="img" aria-label={t('cardUnread')} /> : null}
        <span className="muted u-iflex" aria-hidden="true">{typeIcon(notification.type)}</span>
        <strong className={isUnread ? undefined : 'notifpage-card-title--read'}>{notification.title}</strong>
        {repeats ? <span className="muted u-fs-12">{t('cardRepeats', { count: repeats })}</span> : null}
        {resolution ? (
          <span className="chip chip--muted">{t(RESOLUTION_KEYS[resolution.state])}</span>
        ) : notification.priority === 'high' || notification.priority === 'urgent' ? (
          priorityChip(notification.priority, t)
        ) : null}
        {until ? <span className="chip chip--muted">{t('snoozedUntil', { when: formatDateTime(until) })}</span> : null}
        <span className="muted u-ml-auto u-fs-12" title={formatDateTime(notification.createdAt)}>
          {when ?? formatDateTime(notification.createdAt)}
        </span>
        {menu.length > 0 ? (
          <Menu
            label={t('cardMoreActions')}
            triggerTitle={t('cardMoreActions')}
            triggerClassName="icon-button"
            triggerContent={<MoreHorizontalIcon size={15} />}
            items={menu}
            portal
          />
        ) : null}
      </div>
      {projectId !== undefined || asker || reason ? (
        <div className="u-flex u-flex-wrap u-items-center u-gap-2 u-mb-2 u-fs-12 muted">
          <SubjectChip projectId={projectId} projectNames={projectNames} />
          {asker ? <span>{t('cardFrom', { asker })}</span> : null}
          {reason ? (
            <span>
              {reason.kind === 'named' ? t('cardReasonNamed')
                : reason.role === 'admin' ? t('cardReasonAdmins')
                : t('cardReasonRole', { role: reason.role })}
            </span>
          ) : null}
        </div>
      ) : null}
      {message ? <p className="notifpage-card-message">{message}</p> : null}
      {actionHref && !actionIsSelf ? (
        <div className="u-mb-2">
          <Link to={actionHref} className="inline-link u-fs-12">
            {t(actionLabelKeyFor(notification.type, notification.actionUrl))} →
          </Link>
        </div>
      ) : null}

      {isActionNeeded(notification) && notification.runId && (
        <InlineInterruptResolver
          runId={notification.runId}
          interruptId={notification.interruptId}
          onResolved={onResolved}
        />
      )}

      {repeats && onToggleExpanded ? (
        <div className="u-mt-2">
          <Button variant="quiet" size="sm" aria-expanded={Boolean(expanded)} onClick={onToggleExpanded}>
            {expanded ? t('cardShowFewer') : t('cardShowAll', { count: repeats })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

interface ResolverProps {
  runId: string;
  interruptId?: string | undefined;
  onResolved: () => void;
}

function InlineInterruptResolver({ runId, interruptId, onResolved }: ResolverProps): JSX.Element | null {
  const { t } = useTranslation('notifications');
  const [open, setOpen] = useState<OpenInterrupt | null>(null);
  const [error, setError] = useState<string | null>(null);
  // ADR 1124 D3 — a 404 is "not openable here": the run is gone, or (ADR 1121) it
  // is a client run this person may not read. Never claim which.
  const [unavailable, setUnavailable] = useState(false);
  // ADR 0778 (`APUX-14`) — `open` is null both while the fetch is pending and
  // when nothing is open, so every row briefly claimed "resolved elsewhere"
  // on load. Track the settle separately.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await listOpenInterrupts(runId);
        if (cancelled) return;
        // Prefer the interrupt the notification points at; fall back
        // to whatever's open if the BE event came in before the
        // notification metadata had the id, or the row drifted.
        const match = interruptId
          ? (list.find((i) => i.interruptId === interruptId) ?? list[0] ?? null)
          : (list[0] ?? null);
        setOpen(match);
        setLoaded(true);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) setUnavailable(true);
        else setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => { cancelled = true; };
  }, [runId, interruptId]);

  if (unavailable) return <div className="muted u-fs-12">{t('interruptUnavailable')}</div>;
  if (error) return <Notice variant="error">{t('interruptLoadFailed')}</Notice>; // R2 IB-SP-8
  if (!loaded) return <div className="muted u-fs-12" aria-busy="true">{t('common:loading')}</div>;
  if (!open) {
    return (
      <div className="muted u-fs-12">
        {t('interruptResolvedElsewhere')}
      </div>
    );
  }
  return (
    <div className="notifpage-resolver">
      <RenderInterrupt runId={runId} active={open} onResolved={onResolved} />
    </div>
  );
}
