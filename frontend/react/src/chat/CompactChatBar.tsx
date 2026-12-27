/**
 * ADR 1284 — the shared chat's header on a phone (Material 3 compact window,
 * < 600px). Who you are talking to and what about come first ("Voga /
 * Bellhaven Cottage"); the model controls, the cost and the low-frequency
 * actions move into the one ⋮ More menu. New chat stays an icon button.
 *
 * Shared by both chat shells so the two can't drift: the single-session
 * `ChatHeader` renders it in place of its wide row, and the multi-tab deck
 * (`TabSession`) renders it at the top of each tab in place of the phone
 * subline. Reuses the `ui/Menu` primitive (roving focus, Escape, focus return),
 * `ui/IconButton` (a required accessible name) and `ui/Modal` (focus trap).
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconButton } from '../ui/IconButton.js';
import { Menu, type MenuAction, type MenuEntry } from '../ui/Menu.js';
import { Modal } from '../ui/Modal.js';
import { ChevronDownIcon, MoreHorizontalIcon, PencilIcon } from '../ui/icons/index.js';
import { ConfiguredProviderCard } from '../byok/ConfiguredProviderCard.js';
import type { BYOKActiveConfig } from '../byok/lib/useBYOKConfig.js';
import { formatUsd } from './lib/cost.js';

export function CompactChatBar({
  className,
  leading,
  title,
  subject,
  onNewChat,
  menuItems,
  switcher,
}: {
  /** Extra class on the row (`chathdr` in the single-session shell, so it keeps
   *  the top-app-bar block size). */
  className?: string;
  /** A control before the title: the rail toggle, the only way to the
   *  conversation list on a phone in the single-session shell. */
  leading?: ReactNode;
  /** The agent answering (or `#channel` in a channel). */
  title: string;
  /** What the conversation is about, when it has a subject with a readable name. */
  subject?: string | undefined;
  /** Absent hides the New chat button (an empty conversation has nothing to leave). */
  onNewChat?: (() => void) | undefined;
  menuItems: MenuEntry[];
  /** ADR 1284 P2 — the multi-tab deck's open tabs. When set, the title block is the
   *  menu button that lists them (the deck hides its tab strip on a phone). */
  switcher?: { label: string; items: MenuEntry[] } | undefined;
}): JSX.Element {
  const { t } = useTranslation('chat');
  return (
    <div className={`chat-compact-bar${className ? ` ${className}` : ''}`}>
      {leading}
      {switcher ? (
        // The heading still names the conversation; the button inside it carries the
        // menu-button contract (`ui/Menu`: aria-haspopup, aria-expanded, roving focus,
        // Escape returns focus here). An ARIA heading, not <h2>: the menu's wrapper and
        // list are not phrasing content, which an <h2> may only hold.
        <div role="heading" aria-level={2} className="chat-compact-bar__title chat-compact-bar__title--switch">
          <Menu
            label={switcher.label}
            align="start"
            triggerClassName="chat-compact-bar__switch"
            triggerContent={(
              <>
                <span className="chat-compact-bar__switch-text">
                  <span className="chat-compact-bar__agent u-truncate">{title}</span>
                  {subject ? <span className="chat-compact-bar__subject u-truncate">{subject}</span> : null}
                </span>
                <ChevronDownIcon size={18} className="chat-compact-bar__switch-chevron" />
              </>
            )}
            items={switcher.items}
          />
        </div>
      ) : (
        <div className="chat-compact-bar__title">
          <h2 className="chat-compact-bar__agent u-truncate">{title}</h2>
          {subject ? <p className="chat-compact-bar__subject u-truncate">{subject}</p> : null}
        </div>
      )}
      <div className="chat-compact-bar__actions">
        {onNewChat ? (
          <IconButton label={t('newChat')} icon={<PencilIcon size={20} />} onClick={onNewChat} />
        ) : null}
        {menuItems.length > 0 ? (
          <Menu
            label={t('moreActions')}
            triggerClassName="icon-button chat-compact-bar__more"
            triggerContent={<MoreHorizontalIcon size={20} />}
            items={menuItems}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The ⋮ entry that stands in for the wide header's model zone and cost figure,
 * plus the dialog it opens: the same BYOK provider card and per-exchange model
 * switcher the wide header shows, and what the conversation has cost.
 */
export function useCompactModelMenu({
  config,
  stored,
  onChangeProvider,
  onRemoveProvider,
  modelSwitcher,
  costUsd,
}: {
  config: BYOKActiveConfig;
  stored: boolean;
  onChangeProvider: () => void;
  onRemoveProvider: () => void | Promise<void>;
  modelSwitcher?: ReactNode;
  costUsd: number;
}): { item: MenuAction; dialog: JSX.Element | null } {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const close = (): void => setOpen(false);
  return {
    item: { id: 'model', label: t('compactModelItem'), onSelect: () => setOpen(true) },
    dialog: open ? (
      <Modal label={t('compactModelDialogTitle')} onClose={close} className="surface-card hire-modal chat-compact-model" showClose>
        <h2 className="chat-compact-model__title">{t('compactModelDialogTitle')}</h2>
        <ConfiguredProviderCard
          config={config}
          // The wizard replaces the chat; leave the dialog first so focus has a home.
          onChange={() => { close(); onChangeProvider(); }}
          onRemoved={onRemoveProvider}
          compact
          stored={stored}
        />
        {modelSwitcher ? <div className="chat-compact-model__switcher">{modelSwitcher}</div> : null}
        {costUsd > 0 ? (
          <p className="chat-compact-model__cost">{t('totalSessionCost', { cost: formatUsd(costUsd) })}</p>
        ) : null}
      </Modal>
    ) : null,
  };
}
