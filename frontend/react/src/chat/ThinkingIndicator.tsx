/**
 * Pre-token "thinking" heartbeat shown in an assistant bubble before any
 * content or reasoning has streamed. Three muted dots whose pulse tempo is the
 * REAL streamed cadence (`--think-dur` from `useStreamCadence`): a calm beat
 * while the model deliberates, quickening the instant output begins.
 *
 * Shares the `.think-dot` look with the in-flight ThoughtsDisclosure so the
 * bare state and the reasoning disclosure read as one continuous gesture.
 * Reduced-motion is handled in global.css (dots hold static, still visible).
 *
 * While the provider is limiting requests (`waitUntil`) the label says so, with the
 * wait as announced: not a countdown, which a screen reader would read every second.
 */

import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

export function ThinkingIndicator({ durationVar, waitUntil }: { durationVar: string; waitUntil?: number | undefined }): JSX.Element {
  const { t } = useTranslation('chat');
  const [waitSeconds, setWaitSeconds] = useState(0);
  useEffect(() => {
    const left = waitUntil === undefined ? 0 : waitUntil - Date.now();
    setWaitSeconds(left > 0 ? Math.ceil(left / 1000) : 0);
    if (left <= 0) return undefined;
    const timer = setTimeout(() => setWaitSeconds(0), left);
    return () => clearTimeout(timer);
  }, [waitUntil]);
  return (
    <span
      className="think-indicator"
      style={{ '--think-dur': durationVar } as CSSProperties}
      aria-live="polite"
    >
      <span>{waitSeconds > 0 ? t('providerWaitLabel', { count: waitSeconds }) : t('thinkingLabel')}</span>
      <span className="think-dots u-gap-0-5" aria-hidden>
        <span className="think-dot" />
        <span className="think-dot" />
        <span className="think-dot" />
      </span>
    </span>
  );
}
