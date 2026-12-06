/**
 * AgentChatPage — ADR 1040 D5, built by ADR 1213 D5. A full-height page for ONE
 * agent's conversations, mounted inside an adopter's own site page (KickTodo's
 * `/guide`, Book AI's `/books/guide`) rather than sending the user to the
 * console chat.
 *
 * A COMPOSITION, not a third chat surface:
 *
 *   ConversationsRail  (existing; the list is useChatSessions({ agentId }))
 *     └─ leftFooter slot
 *   EmbeddedChatPanel  (existing; persist + conversationId, ADR 1040 D1/D3)
 *   rightRail slot     (the adopter's context: a brief, decisions, memories)
 *
 * Layout (ADR 1213 D5): three columns at 1024px and up; the right rail becomes a
 * drawer below that, and the conversation list too below 860px. The page
 * fills its parent's height; mount it on a `site` route declared
 * `chrome: 'chat'` (ADR 1213 D4) so that height is the viewport under the site
 * header and only the message feed scrolls.
 *
 * Single-agent scope (D5): the submit path is the embed's core subset — no `@@`
 * board cadence, no project convene. Signed out or with no provider, the panel's
 * own gate fills the page and the rails are not shown.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { MenuIcon, XIcon } from '../ui/icons/index.js';
import { useBYOKConfig } from '../byok/lib/useBYOKConfig.js';
import { EmbeddedChatPanel, type EmptyStateActions, type ToolLabels } from './EmbeddedChatPanel.js';
import { ConversationsRail } from './conversations/ConversationsRail.js';
import { useChatSessions } from './hooks/useChatSessions.js';

export interface AgentChatPageProps {
  /** REQUIRED — the agent this page is (its persona drives every turn). */
  agentId: string;
  /** The page heading. The adopter supplies the user's label for the agent. */
  title: ReactNode;
  /** A small line above the title ("Your guide"). */
  eyebrow?: ReactNode;
  /** Beside the title: the adopter's own controls (rename, a trust chip). */
  headerActions?: ReactNode;
  /** Under the heading, always visible: a required disclosure, for example. */
  notice?: ReactNode;
  /** Under the conversation list (manage the agent, its memories). */
  leftFooter?: ReactNode;
  /** The right column. Omitted: two columns. */
  rightRail?: ReactNode;
  /** The right column's accessible name (it is a labelled region). */
  rightRailLabel?: string;
  renderEmptyState?: (onPick: (text: string) => void, actions: EmptyStateActions) => ReactNode;
  onManageProvider?: () => void;
  byokFallback?: ReactNode;
  composerPlaceholder?: string;
  toolLabels?: ToolLabels;
  /** ADR 0596 — a tick per finished turn, so the rail can re-read its state. */
  onTurnSettled?: () => void;
}

type Drawer = 'none' | 'conversations' | 'details';

export function AgentChatPage({
  agentId, title, eyebrow, headerActions, notice, leftFooter, rightRail, rightRailLabel,
  renderEmptyState, onManageProvider, byokFallback, composerPlaceholder, toolLabels, onTurnSettled,
}: AgentChatPageProps): JSX.Element {
  const { t } = useTranslation('chat');
  const { config, isValid, status } = useBYOKConfig();
  const sessions = useChatSessions({ agentId });
  /** The conversation the panel should open; `undefined` = a fresh one. */
  const [openId, setOpenId] = useState<string | undefined>(undefined);
  /** The conversation the panel holds right now (it reports minted ids too). */
  const [currentId, setCurrentId] = useState<string | null>(null);
  /** Bumped by "New" so a fresh conversation remounts even from a fresh one. */
  const [freshKey, setFreshKey] = useState(0);
  const [drawer, setDrawer] = useState<Drawer>('none');
  const headingId = useId();
  const listedRef = useRef<ReadonlySet<string>>(new Set());
  listedRef.current = new Set(sessions.sessions.map((s) => s.sessionId));
  const refreshRef = useRef(sessions.refresh);
  refreshRef.current = sessions.refresh;

  // A first send creates the row, and `ensureSessionInBackend` broadcasts
  // nothing: re-read the list once when the panel reports an id it lacks.
  const onConversationId = useCallback((id: string) => {
    setCurrentId(id);
    if (!listedRef.current.has(id)) void refreshRef.current();
  }, []);
  const onSettled = useCallback(() => {
    if (currentId && !listedRef.current.has(currentId)) void refreshRef.current();
    onTurnSettled?.();
  }, [currentId, onTurnSettled]);

  const openConversation = (id: string): void => { setOpenId(id); setDrawer('none'); };
  const startFresh = (): void => {
    setOpenId(undefined);
    setCurrentId(null);
    setFreshKey((k) => k + 1);
    setDrawer('none');
  };
  const onDelete = async (id: string): Promise<void> => {
    await sessions.remove(id);
    if (id === currentId) startFresh();
  };

  // Escape closes an open drawer (the rails are dialogs only while drawn over).
  useEffect(() => {
    if (drawer === 'none') return undefined;
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setDrawer('none'); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawer]);

  const panel = (
    <EmbeddedChatPanel
      key={freshKey}
      agentId={agentId}
      persist
      {...(openId !== undefined ? { conversationId: openId } : {})}
      onConversationId={onConversationId}
      onTurnSettled={onSettled}
      hideContinueInFullChat
      {...(renderEmptyState ? { renderEmptyState } : {})}
      {...(onManageProvider ? { onManageProvider } : {})}
      {...(byokFallback !== undefined ? { byokFallback } : {})}
      {...(composerPlaceholder ? { composerPlaceholder } : {})}
      {...(toolLabels ? { toolLabels } : {})}
    />
  );

  const header = (
    <div className="agent-chat-page__header">
      <div className="agent-chat-page__heading">
        {eyebrow ? <p className="agent-chat-page__eyebrow">{eyebrow}</p> : null}
        <h1 id={headingId} className="agent-chat-page__title">{title}</h1>
      </div>
      {headerActions ? <div className="agent-chat-page__actions">{headerActions}</div> : null}
    </div>
  );

  // The gate (signed out, no provider, unreachable) fills the page alone: a
  // conversation list for a caller who cannot converse would be noise.
  const gated = status !== 'loading' && (!config || !isValid);
  if (gated) {
    return (
      <section className="agent-chat-page agent-chat-page--gated" aria-labelledby={headingId}>
        <div className="agent-chat-page__main">
          {header}
          {notice ? <div className="agent-chat-page__notice">{notice}</div> : null}
          <div className="agent-chat-page__conversation">{panel}</div>
        </div>
      </section>
    );
  }

  const cls = ['agent-chat-page', rightRail ? 'agent-chat-page--with-rail' : '', drawer !== 'none' ? `agent-chat-page--drawer-${drawer}` : '']
    .filter(Boolean).join(' ');
  return (
    <section className={cls} aria-labelledby={headingId}>
      <div className="agent-chat-page__list">
        <ConversationsRail
          conversations={sessions.sessions}
          isLoading={sessions.isLoading}
          error={sessions.error}
          activeSessionId={currentId}
          onRefresh={sessions.refresh}
          onSelect={openConversation}
          onRename={sessions.rename}
          onDelete={onDelete}
          onNewChat={startFresh}
          onClose={() => setDrawer('none')}
        />
        {leftFooter ? <div className="agent-chat-page__list-footer">{leftFooter}</div> : null}
      </div>

      <div className="agent-chat-page__main">
        <div className="agent-chat-page__bar">
          <Button
            variant="quiet" size="sm" className="agent-chat-page__toggle agent-chat-page__toggle--list"
            aria-expanded={drawer === 'conversations'}
            onClick={() => setDrawer((d) => (d === 'conversations' ? 'none' : 'conversations'))}
          >
            <MenuIcon size={18} aria-hidden /> {t('conversationsHeading')}
          </Button>
          {header}
          {rightRail ? (
            <Button
              variant="quiet" size="sm" className="agent-chat-page__toggle agent-chat-page__toggle--details"
              aria-expanded={drawer === 'details'}
              onClick={() => setDrawer((d) => (d === 'details' ? 'none' : 'details'))}
            >
              {rightRailLabel ?? t('agentChatDetails')}
            </Button>
          ) : null}
        </div>
        {notice ? <div className="agent-chat-page__notice">{notice}</div> : null}
        <div className="agent-chat-page__conversation">{panel}</div>
      </div>

      {rightRail ? (
        <aside className="agent-chat-page__rail" aria-label={rightRailLabel ?? t('agentChatDetails')}>
          <div className="agent-chat-page__rail-close">
            <Button variant="quiet" size="sm" aria-label={t('agentChatCloseDetails')} onClick={() => setDrawer('none')}>
              <XIcon size={16} aria-hidden />
            </Button>
          </div>
          {rightRail}
        </aside>
      ) : null}

    </section>
  );
}
