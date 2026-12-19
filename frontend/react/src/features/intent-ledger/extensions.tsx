import { lazy } from 'react';
import { useTranslation } from 'react-i18next';
import type { FeatureLazyExtensions } from '../registry.js';

const IntentLedgerButton = lazy(() => import('./IntentLedgerPanel.js').then((m) => ({ default: m.IntentLedgerButton })));
const IntentLedgerModal = lazy(() => import('./IntentLedgerModal.js'));

/** The deck menu entry's label, from this feature's own catalog. */
function MissionMenuLabel(): JSX.Element {
  const { t } = useTranslation('intent-ledger');
  return <>{t('button', { defaultValue: 'Mission' })}</>;
}

/** Core-shrink Wave 4 (ADR 1241 U13) — loaded with the surfaces that read it (the chat
 *  header and the deck), never in the entry chunk. Both show only while the
 *  `intent-ledger` toggle is on, and only once the conversation has a turn (IL2UX-1:
 *  before that the mission has nothing to attach to and the read is a 404). */
export const extensions: FeatureLazyExtensions = {
  chatHeaderActions: [{
    id: 'mission',
    render: (ctx) => (ctx.hasTurns
      ? <IntentLedgerButton sessionId={ctx.sessionId} {...(ctx.lastUserMessage ? { lastUserMessage: ctx.lastUserMessage } : {})} />
      : null),
    menu: {
      label: <MissionMenuLabel />,
      when: (ctx) => ctx.hasTurns,
      Dialog: IntentLedgerModal,
    },
  }],
};
