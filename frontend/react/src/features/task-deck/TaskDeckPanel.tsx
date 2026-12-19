/**
 * ADR 0133 Phase 4 — the task-deck ENTRY (the chat-header button).
 *
 * `TaskDeckButton` is contributed to the chat header through the `chatHeaderActions`
 * slot (core-shrink W1c, ADR 1241), which shows it only while the `task-deck` toggle
 * is on and the plan entitles it. It LAZY-loads the modal body, so the button chunk
 * stays small (the 0132-P5 lazy precedent).
 *
 * @see docs/adr/0133-run-task-deck.md
 */
import { Button } from '../../ui/Button.js';
import { lazy, Suspense, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ColumnsIcon } from '../../ui/icons/index.js';

const TaskDeckModal = lazy(() => import('./TaskDeckModal.js'));

// TD2UX-2: the accessible name IS the visible label (WCAG 2.5.3) — no aria-label that says something else.
export function TaskDeckButton({ conversationRunId }: { conversationRunId?: string }): JSX.Element {
  const { t } = useTranslation('task-deck');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" className="u-fs-11" onClick={() => setOpen(true)} title={t('openTitle')}>
        <ColumnsIcon size={14} /> {t('button')}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <TaskDeckModal {...(conversationRunId ? { conversationRunId } : {})} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
