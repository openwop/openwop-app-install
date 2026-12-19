/**
 * ADR 0853 D2 — "Record as decision" on a message: the chat's SEAM (core-shrink W2c,
 * ADR 1241).
 *
 * The chat owns the message action and the dialog slot; a feature owns where a
 * decision goes. Features declare `chatDecisionRecorders` in their lazy extensions
 * (`features/featureExtensions.ts`); the team intent ledger is today's only one. The
 * hook takes the first recorder whose feature is visible (toggle on) and not
 * plan-locked, asks it where a message from this conversation would be recorded, and
 * offers `onRecord` plus the recorder's dialog only when it answers. No recorder, no
 * answer or a failed lookup ⇒ no action: the message menu stays as it was. The chat
 * never imports a recorder, so a distribution that excludes the ledger ships none of
 * it and the action is simply absent.
 */
import { Suspense, useCallback, useEffect, useState } from 'react';
import { featureChatDecisionRecorders } from '../../features/featureExtensions.js';
import type { FeatureChatDecisionRecorder } from '../../features/registry.js';
import { useFeatureLocked, useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { messageText, type ChatMessage } from '../types.js';

export type OwnedDecisionRecorder = FeatureChatDecisionRecorder & { featureId: string };

const RECORDERS: OwnedDecisionRecorder[] = featureChatDecisionRecorders();

export function useRecordDecision(
  { sessionId, projectIdHint, isChannel }: { sessionId: string; projectIdHint: string | null; isChannel: boolean },
  recorders: readonly OwnedDecisionRecorder[] = RECORDERS,
): {
  onRecord: ((m: ChatMessage) => void) | undefined;
  dialog: JSX.Element | null;
} {
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  const recorder = recorders.find((r) => visible(r.featureId) && !locked(r.featureId)) ?? null;
  const [target, setTarget] = useState<{ recorder: OwnedDecisionRecorder; value: unknown } | null>(null);
  const [open, setOpen] = useState<ChatMessage | null>(null);

  useEffect(() => {
    setTarget(null);
    if (!recorder) return;
    let live = true;
    recorder.resolveTarget({ sessionId, projectIdHint, isChannel }).then(
      (value) => { if (live && value !== null && value !== undefined) setTarget({ recorder, value }); },
      () => { /* no action offered: the message menu stays as it was */ },
    );
    return () => { live = false; };
  }, [recorder, sessionId, projectIdHint, isChannel]);

  const onRecord = useCallback((m: ChatMessage) => setOpen(m), []);
  if (!target || target.recorder !== recorder) return { onRecord: undefined, dialog: null };
  const { Dialog } = target.recorder;
  return {
    onRecord,
    dialog: open ? (
      <Suspense fallback={null}>
        <Dialog target={target.value} message={{ id: open.id, text: messageText(open) }} sessionId={sessionId} onClose={() => setOpen(null)} />
      </Suspense>
    ) : null,
  };
}
