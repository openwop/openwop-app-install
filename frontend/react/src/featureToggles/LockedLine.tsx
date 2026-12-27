/**
 * LockedLine (ADR 0419) — `LockedState`'s answer for PARTS of a page, in one line.
 * Its own file so `LockedState` keeps importing only what the entry chunk holds;
 * `FeatureGate` loads it lazily.
 */
import { Fragment, type ReactElement, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LockedUpsellView } from '../features/registry.js';
import { formatList } from '../i18n/format.js';
import { telemetry } from '../platform/telemetry.js';
import { InlineState } from '../ui/InlineState.js';
import { LockIcon } from '../ui/icons/index.js';
import { notePaywall, readUpsell } from './LockedState.js';

/** One locked part of a page: the feature that owns it and the name the page gives it. */
export interface LockedPart { featureId: string; label: string }

/**
 * The locked parts of a page as ONE line (`FeatureGate`): their names, then one
 * action per bundle that sells them. It asks the same upsell the locked page asks,
 * so what may be bought, and by whom, is decided in one place. The names show at
 * once; the action follows when the store has answered.
 */
export function LockedLine({ parts }: { parts: readonly LockedPart[] }): ReactElement {
  const { t } = useTranslation('featureToggles');
  const key = [...new Set(parts.map((p) => p.featureId))].join(' ');
  const [answer, setAnswer] = useState<{ key: string; upsells: Array<LockedUpsellView | null> } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const ids = key.split(' ');
    void Promise.all(ids.map(readUpsell)).then((upsells) => {
      if (cancelled) return;
      setAnswer({ key, upsells });
      ids.forEach((feature, i) => {
        const u = upsells[i];
        telemetry.reportEvent('app.entitlement.locked_view', { feature, buyable: u?.purchasable === true, ...(u ? { bundle: u.bundleId } : {}) });
        notePaywall('impression', feature, 'page-card');
      });
    });
    return () => { cancelled = true; };
  }, [key]);

  // An answer for another set of parts is not an answer for this one.
  const upsells = answer?.key === key ? answer.upsells : null;
  const ids = key.split(' ');
  const byBundle = new Map<string, { view: LockedUpsellView; features: string[] }>();
  upsells?.forEach((view, i) => {
    if (!view) return;
    const held = byBundle.get(view.bundleId);
    if (held) held.features.push(ids[i]!);
    else byBundle.set(view.bundleId, { view, features: [ids[i]!] });
  });
  return (
    <InlineState
      kind="empty"
      message={(
        <span className="u-iflex u-items-center u-gap-2">
          <LockIcon size={16} />
          {t('lockedLine', { names: formatList([...new Set(parts.map((p) => p.label))]) })}
        </span>
      )}
      action={upsells ? (
        <>
          {[...byBundle.values()].map(({ view, features }) => (
            <Fragment key={view.bundleId}>
              {view.renderAction({
                onUpsellClick: () => {
                  for (const feature of features) {
                    telemetry.reportEvent('app.entitlement.upsell_click', { feature, bundle: view.bundleId, target: 'bundle' });
                    notePaywall('click', feature, 'page-card');
                  }
                },
              })}
            </Fragment>
          ))}
          {upsells.some((u) => u === null) ? <span>{t('lockedLineAskAdmin')}</span> : null}
        </>
      ) : undefined}
    />
  );
}
