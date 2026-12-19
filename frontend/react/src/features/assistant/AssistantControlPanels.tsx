/**
 * The assistant's two Overview panels on the agent workspace, contributed through
 * the registry's `agentOverviewPanels` slot (core-shrink, ADR 1241 P5). Moved here
 * from `agents/AgentWorkspacePage.tsx` unchanged, so the core page never imports
 * the assistant, and a distribution that excludes it ships none of this.
 */
import { useEffect, useState } from 'react';
import { getAgentProfile } from '../../agents/rosterClient.js';
import { RecurringTasksPanel } from './RecurringTasksPanel.js';
import { AgentHealthPanel } from './AgentHealthPanel.js';

/**
 * AST-UX-2 — the assistant's OFF SWITCH, gated on the CAPABILITY.
 *
 * These two panels are the only surface in the product that can pause a
 * perception loop or read the assistant's action health. They used to render
 * under `entry.roleKey === 'chief-of-staff'`, which is the exact role↔capability
 * fusion ADR 0023 §Correction removed: the backend resolves the acting assistant
 * agent purely by the `assistant` capability and says so at the seam
 * (`features/assistant/capability.ts`, `actionApproval.ts`). So a tenant whose
 * capability-activated agent carried any other roleKey had loops drafting and
 * sending on a cron with NO reachable pause control.
 *
 * THE GATE IS A UNION, DELIBERATELY, and this is the "widening a predicate
 * creates a new state" rule applied to itself. Reading `capabilities` alone
 * would be a NARROWING for one real population: `ensureAssistantAgent` only
 * self-heals the capability flag onto the seeded `chief-of-staff` holder the
 * first time something enqueues an action or enables a loop
 * (`capability.ts DEFAULT_ASSISTANT_SEED_ROLE`), so a tenant seeded before the
 * flag — and before it ever used the feature — would have LOST the panels
 * entirely. The roleKey arm is therefore kept as exactly what the backend calls
 * it: a bootstrap fallback, to be deleted when every seed carries the flag in
 * data. Nobody who could reach the panels before loses them; agents that could
 * not, and should, gain them.
 *
 * The read is best-effort: a missing/unreadable profile means "no capability",
 * never an error surface — the loops panel does its own failure reporting.
 */
export function AssistantControlPanels(
  { rosterId, roleKey, persona }: { rosterId: string; roleKey: string | undefined; persona: string },
): JSX.Element | null {
  const [capable, setCapable] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setCapable(false);
    void getAgentProfile(rosterId)
      .then((p) => { if (!cancelled) setCapable(Boolean(p?.capabilities?.includes('assistant'))); })
      .catch(() => { /* no profile / not readable → capability unproven */ });
    return () => { cancelled = true; };
  }, [rosterId]);
  if (!capable && roleKey !== 'chief-of-staff') return null;
  return (
    <div className="u-mt-4 u-grid u-gap-4">
      <RecurringTasksPanel />
      <AgentHealthPanel persona={persona} />
    </div>
  );
}
