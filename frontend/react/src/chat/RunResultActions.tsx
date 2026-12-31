/**
 * Issue 5793 — the next steps features offer on a finished run's card
 * (`WorkflowCompletionCard`): "send this to the client", "make the order".
 *
 * Features declare them through the registry's `runResultActions` lazy extension. An
 * action shows only on a run its `match` accepts, and only while its feature is visible
 * and not plan-locked, like the chat header's actions. It is a button and nothing more:
 * it holds no authority, so whatever it calls keeps its own access check and approval.
 * An action that throws, in `match` or in its component, takes only itself away.
 */
import { Suspense } from 'react';
import { featureRunResultActions } from '../features/featureExtensions.js';
import type { FeatureRunResultAction } from '../features/registry.js';
import { useFeatureLocked, useFeatureVisible } from '../featureToggles/FeatureAccessContext.js';
import { ErrorBoundary } from '../ui/ErrorBoundary.js';
import type { WorkflowRunState } from './types.js';

type OwnedAction = FeatureRunResultAction & { featureId: string };

const ACTIONS: OwnedAction[] = featureRunResultActions();

function MatchedAction({ action, run }: { action: OwnedAction; run: WorkflowRunState }): JSX.Element | null {
  return action.match(run) ? <action.component run={run} /> : null;
}

export function RunResultActions({ run, actions = ACTIONS }: { run: WorkflowRunState; actions?: readonly OwnedAction[] }): JSX.Element {
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  return (
    <>
      {actions.filter((a) => visible(a.featureId) && !locked(a.featureId)).map((a) => (
        <ErrorBoundary key={`${a.featureId}:${a.id}`} fallback={() => null} label="run-result-action">
          <Suspense fallback={null}><MatchedAction action={a} run={run} /></Suspense>
        </ErrorBoundary>
      ))}
    </>
  );
}
