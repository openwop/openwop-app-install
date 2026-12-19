/**
 * ADR 0136 Phase 5 — the chat-header Intent Ledger button + lazy modal; the heavier
 * modal (`IntentLedgerModal`) is fetched on first open (the CapabilityScopeButton lazy
 * precedent). Core-shrink Wave 4 (ADR 1241 U13): the header reaches it only through the
 * `chatHeaderActions` slot (`./extensions.tsx`), so it is in no core chunk, and it shows
 * only while the `intent-ledger` toggle is on (default ON). A no-op until a user drafts
 * a mission.
 *
 * @see docs/adr/0136-intent-ledger.md
 */
import { Button } from '../../ui/Button.js';
import { lazy, Suspense, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlagIcon } from '../../ui/icons/index.js';

const IntentLedgerModal = lazy(() => import('./IntentLedgerModal.js'));

export function IntentLedgerButton({ sessionId, lastUserMessage }: { sessionId: string; lastUserMessage?: string }): JSX.Element {
  const { t } = useTranslation('intent-ledger');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" className="u-fs-11" onClick={() => setOpen(true)} aria-label={t('button', { defaultValue: 'Mission' })} title={t('title', { defaultValue: 'Mission contract' })}>
        <FlagIcon size={14} /> {t('button', { defaultValue: 'Mission' })}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <IntentLedgerModal sessionId={sessionId} onClose={() => setOpen(false)} {...(lastUserMessage ? { lastUserMessage } : {})} />
        </Suspense>
      )}
    </>
  );
}
