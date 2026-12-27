/**
 * Left rail — single sidebar hosting two tab panels: the Conversations rail
 * (ADR 0043, the persistent-conversation list that folds in the open chat's
 * participants) and the Workflow Progress panel.
 *
 * Layout (two-pane, mirrors Slack/Teams — a mode rail + a list column):
 *   - Open  → 320px at the left of the chat, split into a skinny VERTICAL mode
 *             rail (icon + micro-label per mode: Conversations · Workflow ·
 *             Reviews, active mode marked by a clay left-edge tick) and the
 *             active panel filling the rest.
 *   - Closed → rail is hidden entirely. ChatHeader's rail-toggle button reopens
 *             to the last-active tab.
 *   - Mobile (viewport < 720) → when open, the rail covers the chat as a
 *             full-width overlay so the panel is readable on phones.
 *
 * The legacy History drawer + Active-agents panel were retired here once the
 * Conversations rail became the default chat IA (ADR 0043) — the rail subsumes
 * both (history → the conversation list; active agents → the open conversation's
 * inline participants).
 */

import { lazy, Suspense } from 'react';
import type { ComponentProps, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { WorkflowProgressPanel } from '../workflowProgress/WorkflowProgressPanel.js';
import { ConversationsRail } from '../conversations/ConversationsRail.js';
// Entry-weight: the inbox panel is the heaviest reviews surface (cards +
// decisions, grown by ADR 0478 HITL) and renders only when the rail panel
// opens — lazy keeps it out of the entry chunk.
const ReviewInboxPanel = lazy(() => import('../reviews/ReviewInboxPanel.js').then((m) => ({ default: m.ReviewInboxPanel })));
import { MessageSquareIcon, WorkflowIcon, InboxIcon } from '../../ui/icons/index.js';

export type LeftRailTab = 'conversations' | 'progress' | 'reviews';

interface TabDescriptor {
  id: LeftRailTab;
  /** i18n key (namespace `chat`) for the tab label, translated at the render site. */
  labelKey: string;
  /** Tab glyph — a small inline-SVG component from `../icons`. */
  icon: ReactNode;
  /** Optional small numeric badge — total workflow runs. */
  badge?: number;
  /** Pre-translated accessible label for the badge (e.g. "reviews pending: 3").
   *  Falls back to the bare count when absent. */
  badgeLabel?: string;
}

interface Props {
  activeTab: LeftRailTab | null;
  /** Switch tabs, or close the rail by passing null. Clicking the
   *  already-active tab also closes — that's the rail's "collapse"
   *  gesture, handled inside the rail. */
  onSelectTab: (tab: LeftRailTab | null) => void;
  isMobile: boolean;
  /** 840–1199px (ADR 1267 CHAT-7 amendment): the rail overlays the thread as a
   *  drawer instead of docking beside it. Ignored under 840, where it covers it. */
  overlay?: boolean;

  /** Omit to drop the Conversations panel entirely (the multi-tab deck owns
   *  conversations via its tab strip + library picker, so its rail is Runs + Reviews
   *  only — ADR 0140). The standalone ChatSidebar always supplies it. */
  conversationsProps?: Omit<ComponentProps<typeof ConversationsRail>, 'onClose'>;
  /** ADR 0768 P2 — omit to move Runs out of the rail (both chat shells now show
   *  runs in the right-hand Workbench). Kept optional for any other host. */
  progressProps?: Omit<ComponentProps<typeof WorkflowProgressPanel>, 'onClose'>;
  reviewsProps: Omit<ComponentProps<typeof ReviewInboxPanel>, 'onClose'>;

  progressBadgeCount?: number;
  /** Pending human-review count (ADR 0068/0070) — drives the Reviews tab badge. */
  reviewsBadgeCount: number;
}

export function LeftRail({
  activeTab,
  onSelectTab,
  isMobile,
  overlay = false,
  conversationsProps,
  progressProps,
  reviewsProps,
  progressBadgeCount,
  reviewsBadgeCount,
}: Props): JSX.Element | null {
  const { t } = useTranslation('chat');
  if (activeTab === null) return null;

  const tabs: TabDescriptor[] = [
    // The Conversations panel is optional — the multi-tab deck omits it (ADR 0140).
    ...(conversationsProps ? [{ id: 'conversations' as const, labelKey: 'tabConversations', icon: <MessageSquareIcon size={16} /> }] : []),
    ...(progressProps ? [{ id: 'progress' as const, labelKey: 'tabWorkflow', icon: <WorkflowIcon size={16} />, ...(progressBadgeCount !== undefined ? { badge: progressBadgeCount } : {}) }] : []),
    { id: 'reviews', labelKey: 'tabReviews', icon: <InboxIcon size={16} />, badge: reviewsBadgeCount, badgeLabel: t('reviewsBadgeA11y', { count: reviewsBadgeCount }) },
  ];

  const close = () => onSelectTab(null);

  return (
    <aside
      aria-label={t('chatToolsAside')}
      className={`leftrail-aside${isMobile ? ' leftrail-aside--mobile' : overlay ? ' leftrail-aside--overlay' : ''}`}
    >
      <TabStrip
        tabs={tabs}
        activeTab={activeTab}
        onSelectTab={(tab) => {
          if (tab === activeTab) {
            close();
          } else {
            onSelectTab(tab);
          }
        }}
      />
      <div
        id={`left-rail-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`left-rail-tab-${activeTab}`}
        className="u-flex-1 u-minh-0 u-minw-0 u-flex u-flex-col"
      >
        {activeTab === 'conversations' && conversationsProps && (
          <ConversationsRail {...conversationsProps} onClose={close} />
        )}
        {activeTab === 'progress' && progressProps && (
          <WorkflowProgressPanel {...progressProps} onClose={close} />
        )}
        {activeTab === 'reviews' && (
          <Suspense fallback={null}>
            <ReviewInboxPanel {...reviewsProps} onClose={close} />
          </Suspense>
        )}
      </div>
    </aside>
  );
}

function TabStrip({
  tabs,
  activeTab,
  onSelectTab,
}: {
  tabs: readonly TabDescriptor[];
  activeTab: LeftRailTab;
  onSelectTab: (tab: LeftRailTab) => void;
}): JSX.Element {
  const { t } = useTranslation('chat');
  // WAI-ARIA tablist roving: Arrow/Home/End move focus to and select another tab.
  const onTabKeyDown = (e: ReactKeyboardEvent) => {
    const i = tabs.findIndex((tab) => tab.id === activeTab);
    let next = i;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    const target = tabs[next];
    if (target && target.id !== activeTab) {
      onSelectTab(target.id);
      document.getElementById(`left-rail-tab-${target.id}`)?.focus();
    }
  };
  return (
    <div
      role="tablist"
      aria-label={t('chatToolTabs')}
      aria-orientation="vertical"
      className="leftrail-tabstrip"
      onKeyDown={onTabKeyDown}
    >
      {tabs.map((tab) => {
        const isActive = tab.id === activeTab;
        const label = t(tab.labelKey);
        return (
          <button
            key={tab.id}
            id={`left-rail-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={`left-rail-panel-${tab.id}`}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onSelectTab(tab.id)}
            title={isActive ? t('tabCloseTitle', { label }) : t('tabSwitchTitle', { label })}
            className={`leftrail-tab${isActive ? ' is-active' : ''}`}
          >
            <span
              aria-hidden
              className="leftrail-tab-icon"
            >{tab.icon}</span>
            {/* Icon-only rail: the label is the accessible name (sr-only) while the
                button `title` supplies the hover tooltip — matches the collapsed
                app-sidebar pattern, and never overflows a skinny rail. */}
            <span className="leftrail-tab-label sr-only">{label}</span>
            {tab.badge !== undefined && tab.badge > 0 && (
              <span
                role="img"
                aria-label={tab.badgeLabel ?? `${tab.badge}`}
                className="leftrail-tab-badge"
              >
                {tab.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
