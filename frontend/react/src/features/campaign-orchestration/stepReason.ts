/**
 * ADR 1246 D6 — the words for why a step stands where it does. The server sends
 * a reason code (`progress.ts` `REASON_CODES`); this feature owns the words
 * (`reason_*`, `stepState_*`). One helper, so the workspace overview and the
 * Studio Home (another feature's namespace) say the same thing.
 *
 * Kept in its own small module so the Home does not pull the overview's
 * components into its bundle.
 *
 * @see docs/adr/1246-campaign-studio-design-gaps.md
 */
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { StepProgress } from './progressClient.js';

type TFn = ReturnType<typeof useTranslation>['t'];
type StepWhy = Pick<StepProgress, 'state' | 'reason'>;

const camel = (code: string): string => code.replace(/[-_]([a-z])/g, (_, c: string) => c.toUpperCase());

/** Its reason, else its state; a step the server did not send is "unknown". */
export function whyOf(t: TFn, s: StepWhy | undefined): string {
  if (!s) return t('stepState_unknown');
  return s.reason ? t(`reason_${camel(s.reason)}`) : t(`stepState_${camel(s.state)}`);
}

/** `whyOf` bound to this feature's namespace, for a caller in another feature. */
export function useStepWhy(): (s: StepWhy | undefined) => string {
  const { t } = useTranslation('campaign-orchestration');
  return useCallback((s: StepWhy | undefined) => whyOf(t, s), [t]);
}
