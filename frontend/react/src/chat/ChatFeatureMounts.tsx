/**
 * Core-shrink Wave 2 (ADR 1241) — the chat surface's feature mounts. Renders the
 * components features contribute through the registry's `chatMounts` lazy extension
 * (`features/featureExtensions.ts`) once chat is ready (`ChatTab`).
 *
 * A mount renders only while its feature is visible (toggle resolved ON) AND not
 * plan-locked for the caller, and unmounts when that stops being true, so whatever it
 * set up (slash commands) is torn down in its own effect cleanup. The chat never
 * imports a feature's mount, so a distribution that excludes the feature ships none
 * of it. `ChatTab` lazy-loads this module, which keeps the registry reader's
 * top-level await off the chat's first render.
 */
import { Suspense } from 'react';
import { featureChatMounts } from '../features/featureExtensions.js';
import type { FeatureChatMount } from '../features/registry.js';
import { useFeatureLocked, useFeatureVisible } from '../featureToggles/FeatureAccessContext.js';

type OwnedMount = FeatureChatMount & { featureId: string };

const MOUNTS: OwnedMount[] = featureChatMounts();

/** The mounts the caller gets: the owning feature visible and not locked. */
export function visibleChatMounts(
  mounts: readonly OwnedMount[],
  visible: (featureId?: string) => boolean,
  locked: (featureId?: string) => boolean,
): OwnedMount[] {
  return mounts.filter((m) => visible(m.featureId) && !locked(m.featureId));
}

export function ChatFeatureMounts({ mounts = MOUNTS }: { mounts?: readonly OwnedMount[] }): JSX.Element {
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  return (
    <>
      {visibleChatMounts(mounts, visible, locked).map((m) => (
        <Suspense key={`${m.featureId}:${m.id}`} fallback={null}>{m.render()}</Suspense>
      ))}
    </>
  );
}
