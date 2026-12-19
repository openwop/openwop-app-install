/**
 * Core-shrink Wave 1 (ADR 1241) — the chat header's feature slot. Renders the
 * actions features contribute through the registry's `chatHeaderActions` lazy
 * extension (`features/featureExtensions.ts`), after the header's own controls.
 *
 * An action shows only while its feature is visible (toggle resolved ON) AND not
 * plan-locked for the caller. A button for a feature the server refuses would open
 * onto a 404 or a 403. The header never imports a feature's action, so a
 * distribution that excludes the feature ships none of it.
 *
 * Core-shrink Wave 4 (ADR 1241 U13) — each action is told its conversation
 * (`ChatHeaderActionContext`), and an action may declare a `menu` form, which the
 * multi-tab deck (no header) lists in each tab's ⋯ menu through
 * `useChatHeaderMenuActions`, under the same visibility rule.
 */
import { Suspense, useMemo, useState } from 'react';
import { featureChatHeaderActions } from '../features/featureExtensions.js';
import type { ChatHeaderActionContext, FeatureChatHeaderAction } from '../features/registry.js';
import type { MenuAction } from '../ui/Menu.js';
import { useFeatureLocked, useFeatureVisible } from '../featureToggles/FeatureAccessContext.js';

type OwnedAction = FeatureChatHeaderAction & { featureId: string };

const ACTIONS: OwnedAction[] = featureChatHeaderActions();

/** The actions the caller may see: the owning feature visible and not locked. */
export function visibleChatHeaderActions(
  actions: readonly OwnedAction[],
  visible: (featureId?: string) => boolean,
  locked: (featureId?: string) => boolean,
): OwnedAction[] {
  return actions.filter((a) => visible(a.featureId) && !locked(a.featureId));
}

export function ChatHeaderFeatureActions({ context, actions = ACTIONS }: { context: ChatHeaderActionContext; actions?: readonly OwnedAction[] }): JSX.Element {
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  return (
    <>
      {visibleChatHeaderActions(actions, visible, locked).map((a) => (
        <Suspense key={`${a.featureId}:${a.id}`} fallback={null}>{a.render(context)}</Suspense>
      ))}
    </>
  );
}

/** The deck form of the header actions: one ⋯ menu entry per visible action that
 *  declares `menu` and whose `when` holds, plus the dialog of the one open. */
export function useChatHeaderMenuActions(
  context: ChatHeaderActionContext,
  actions: readonly OwnedAction[] = ACTIONS,
): { items: MenuAction[]; dialog: JSX.Element | null } {
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const { sessionId, hasTurns, lastUserMessage } = context;
  const keyOf = (a: OwnedAction): string => `${a.featureId}:${a.id}`;
  const shown = visibleChatHeaderActions(actions, visible, locked)
    .filter((a) => a.menu && (a.menu.when?.({ sessionId, hasTurns, ...(lastUserMessage ? { lastUserMessage } : {}) }) ?? true));
  // Memoized on the SET shown (a string), not on `visible`/`locked`, which are new
  // functions every render: the deck rebuilds its menu only when an entry comes or goes.
  const shownKey = shown.map(keyOf).join('\n');
  const items = useMemo<MenuAction[]>(() => {
    const ids = new Set(shownKey.split('\n'));
    return actions.filter((a) => a.menu && ids.has(`${a.featureId}:${a.id}`)).map((a) => {
      const key = `${a.featureId}:${a.id}`;
      return { id: key, label: a.menu!.label, onSelect: () => setOpenKey(key) };
    });
  }, [actions, shownKey]);
  const open = shown.find((a) => keyOf(a) === openKey);
  const Dialog = open?.menu?.Dialog;
  return {
    items,
    dialog: Dialog ? (
      <Suspense fallback={null}>
        <Dialog sessionId={sessionId} hasTurns={hasTurns} {...(lastUserMessage ? { lastUserMessage } : {})} onClose={() => setOpenKey(null)} />
      </Suspense>
    ) : null,
  };
}
