/**
 * ADR 1284 P2 — the multi-tab deck on a phone (M3 compact window, < 600px).
 *
 * The tab strip and the compact header used to stack as two rows. On compact the
 * deck hides the strip and hands everything it did to the compact header
 * (`CompactChatBar`):
 *  - the rail toggle becomes the bar's leading control (with the reviews badge);
 *  - the title block becomes a menu button (`ui/Menu`) listing the open tabs —
 *    each a `menuitemradio`, the current one `aria-checked` — then New chat and
 *    the registered tab kinds, then the current tab's own actions (rename, pin,
 *    move up / down, open in a new window, close);
 *  - the Workbench toggle joins the bar's ⋮ More.
 *
 * A menu item cannot hold a second control, so per-tab actions apply to the
 * current tab: to close another tab, switch to it first. Drag-reorder becomes
 * Move up / Move down (the Alt+Shift+Arrow shortcut already did the same).
 * Medium and expanded windows keep the strip and never build these controls.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MenuEntry } from '../../ui/Menu.js';
import { Button } from '../../ui/Button.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { TextField } from '../../ui/Field.js';
import { MenuIcon, PinIcon } from '../../ui/icons/index.js';
import { projectNameOf } from '../lib/useConversationSubjectName.js';

/** What the deck hands each tab's compact header on a phone. */
export interface CompactDeckControls {
  leading?: ReactNode;
  switcherItems: MenuEntry[];
  tabCount: number;
  /** The deck's own ⋮ entries (the Workbench toggle). */
  menuItems: MenuEntry[];
}

type Subject = { kind: string; id: string };

export interface CompactDeckInput {
  enabled: boolean;
  tabs: readonly { sessionId: string; pinned: boolean }[];
  activeSessionId: string | null;
  titleFor: (sid: string) => string;
  /** The conversation header of a tab, for its subject line. */
  headerFor: (sid: string) => { ownerSubject?: Subject | undefined; client?: { name: string } | undefined } | undefined;
  renderStatus: (sid: string) => ReactNode;
  onFocus: (sid: string) => void;
  onClose: (sid: string) => void;
  onRename: (sid: string, title: string) => void | Promise<void>;
  onReorder: (sid: string, toIndex: number) => void;
  onSetPinned: (sid: string, pinned: boolean) => void;
  onNewTab: () => void;
  newTabKinds: readonly { kind: string; label: string }[];
  onNewTabOfKind: (kind: string) => void;
  onPopOut: (sid: string) => void;
  canPopOut: (sid: string) => boolean;
  onToggleRail: () => void;
  railOpen: boolean;
  railBadgeCount: number;
  workbench?: { open: boolean; badgeCount: number; toggle: () => void } | undefined;
}

/** Subject names of the open tabs, read only on compact. Project names come from the
 *  reader's own project read (cached per id, the ADR 1284 D3 rule); otherwise the
 *  conversation's client snapshot. */
function useTabSubjects(input: CompactDeckInput): Record<string, string> {
  const { enabled, tabs, headerFor } = input;
  const projectBySid = useMemo(() => {
    const out: Record<string, string> = {};
    for (const tab of tabs) {
      const s = headerFor(tab.sessionId)?.ownerSubject;
      if (s?.kind === 'project') out[tab.sessionId] = s.id;
    }
    return out;
  }, [tabs, headerFor]);
  const projectKey = Object.values(projectBySid).sort().join('\n');
  const [projectNames, setProjectNames] = useState<Record<string, string | null>>({});
  useEffect(() => {
    if (!enabled || !projectKey) return undefined;
    let live = true;
    for (const id of new Set(projectKey.split('\n'))) {
      void projectNameOf(id).then((name) => {
        if (live) setProjectNames((prev) => (prev[id] === name ? prev : { ...prev, [id]: name }));
      });
    }
    return () => { live = false; };
  }, [enabled, projectKey]);
  const out: Record<string, string> = {};
  if (!enabled) return out;
  for (const tab of tabs) {
    const pid = projectBySid[tab.sessionId];
    const name = (pid ? projectNames[pid] : null) ?? headerFor(tab.sessionId)?.client?.name.trim();
    if (name) out[tab.sessionId] = name;
  }
  return out;
}

export function useCompactDeckControls(input: CompactDeckInput): { controls: CompactDeckControls | undefined; dialog: JSX.Element | null } {
  const { t } = useTranslation('chat');
  const subjects = useTabSubjects(input);
  const [renaming, setRenaming] = useState<{ sid: string; draft: string } | null>(null);
  const {
    enabled, tabs, activeSessionId, titleFor, renderStatus, onFocus, onClose, onRename, onReorder, onSetPinned,
    onNewTab, newTabKinds, onNewTabOfKind, onPopOut, canPopOut, onToggleRail, railOpen, railBadgeCount, workbench,
  } = input;

  const dialog = renaming ? (
    <CreateDialog
      title={t('multiTabRenameTab', { title: titleFor(renaming.sid) })}
      submitLabel={t('compactTabRenameSubmit')}
      canSubmit={renaming.draft.trim().length > 0}
      errorFallback={t('compactTabRenameFailed')}
      onClose={() => setRenaming(null)}
      onSubmit={async () => {
        const next = renaming.draft.trim();
        if (next !== titleFor(renaming.sid)) await onRename(renaming.sid, next);
      }}
    >
      <TextField
        label={t('compactTabRenameLabel')}
        value={renaming.draft}
        onChange={(e) => setRenaming({ sid: renaming.sid, draft: e.target.value })}
        autoFocus
      />
    </CreateDialog>
  ) : null;

  if (!enabled || tabs.length === 0) return { controls: undefined, dialog };

  const index = tabs.findIndex((tb) => tb.sessionId === activeSessionId);
  const current = index >= 0 ? tabs[index] : undefined;

  const tabItems: MenuEntry[] = tabs.map((tab) => {
    const sid = tab.sessionId;
    const subject = subjects[sid];
    return {
      id: `tab-${sid}`,
      checked: sid === activeSessionId,
      onSelect: () => onFocus(sid),
      label: (
        <span className="chat-tab-switch__item">
          {renderStatus(sid)}
          <span className="chat-tab-switch__text">
            <span className="chat-tab-switch__title u-truncate">{titleFor(sid)}</span>
            {subject ? <span className="chat-tab-switch__subject u-truncate">{subject}</span> : null}
          </span>
          {tab.pinned ? (
            <span className="chat-tab-switch__pinned" role="img" aria-label={t('multiTabPinnedAria')}><PinIcon size={14} /></span>
          ) : null}
        </span>
      ),
    };
  });

  const newItems: MenuEntry[] = [
    { id: 'new-chat', label: t('newChat'), onSelect: onNewTab },
    ...newTabKinds.map((k) => ({ id: `new-${k.kind}`, label: k.label, onSelect: () => onNewTabOfKind(k.kind) })),
  ];

  const currentItems: MenuEntry[] = current ? (() => {
    const sid = current.sessionId;
    const title = titleFor(sid);
    return [
      { id: 'rename', label: t('multiTabRenameTab', { title }), onSelect: () => setRenaming({ sid, draft: title }) },
      { id: 'pin', label: current.pinned ? t('multiTabUnpinTab', { title }) : t('multiTabPinTab', { title }), onSelect: () => onSetPinned(sid, !current.pinned) },
      { id: 'move-up', label: t('compactTabMoveUp'), disabled: index <= 0, onSelect: () => onReorder(sid, index - 1) },
      { id: 'move-down', label: t('compactTabMoveDown'), disabled: index >= tabs.length - 1, onSelect: () => onReorder(sid, index + 1) },
      { id: 'pop-out', label: t('multiTabOpenInNewWindow', { title }), disabled: !canPopOut(sid), onSelect: () => onPopOut(sid) },
      { id: 'close', label: t('multiTabCloseTabNamed', { title }), onSelect: () => onClose(sid) },
    ];
  })() : [];

  const switcherItems: MenuEntry[] = [
    ...tabItems,
    { id: 'sep-new', separator: true },
    ...newItems,
    ...(currentItems.length > 0 ? [{ id: 'sep-current', separator: true } as const, ...currentItems] : []),
  ];

  const leading = (
    <Button
      variant="quiet"
      className={`icon-button chat-compact-bar__rail${railOpen ? ' is-active' : ''}`}
      onClick={onToggleRail}
      aria-pressed={railOpen}
      aria-label={railOpen ? t('closeChatTools') : t('openChatTools')}
      title={t('chatToolsTitle')}
    >
      <MenuIcon size={20} />
      {railBadgeCount > 0 ? <span className="chat-compact-bar__badge">{railBadgeCount}</span> : null}
    </Button>
  );

  const menuItems: MenuEntry[] = workbench ? [{
    id: 'workbench',
    label: workbench.badgeCount > 0
      ? t('compactWorkbenchItem', { label: workbench.open ? t('workbenchHide') : t('workbenchShow'), count: workbench.badgeCount })
      : (workbench.open ? t('workbenchHide') : t('workbenchShow')),
    onSelect: workbench.toggle,
  }] : [];

  return { controls: { leading, switcherItems, tabCount: tabs.length, menuItems }, dialog };
}
