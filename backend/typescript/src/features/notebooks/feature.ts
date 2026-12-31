/**
 * Research Notebooks (ADR 0084) — a thin feature-package vertical slice that
 * composes existing seams (projects + KB + subject memory/knowledge) instead of
 * adding new infrastructure (MEMORY.md no-parallel-architecture law).
 *
 * Wired by appending to BACKEND_FEATURES (features/index.ts) — zero core edits.
 * Tenant-bucketed, OFF by default (a sample/optional product surface).
 *
 * The frontend EmbeddedChatPanel targets the notebooks Research Analyst manifest
 * agent (`vendor.openwop-app.notebooks.agents.researcher`, ADR 0084 Phase 4) — the
 * notebooks-surface analog of the KB Researcher, tool-allowlisted to the
 * notebooks node pack (ask/search over ctx.features.notebooks). Phase-2
 * owner-subject auto-grounding is agent-agnostic, so grounding is preserved and
 * agentic ask/search tools are added. Its pack (and the node pack it tools over)
 * are declared in `requiredPacks` so they are installed whenever notebooks ship.
 */

import type { BackendFeature } from '../types.js';
import { notebooksBuiltinWorkflows } from './summarizeWorkflow.js';
import { registerWorkflowsFeature } from '../../host/workflowFeatureGate.js';
import { registerNotebooksRoutes } from './routes.js';
import { registerNotebooksAgentTools } from './agentTools.js';
import { buildNotebooksSurface } from './surface.js';
import { registerSubjectDependent } from '../../host/subjectDependents.js';
import { onKnowledgeDocumentChanged } from '../../host/knowledgeLifecycle.js';
import { countNotebookSourceState, purgeNotebookSourceState, onNotebookSourceChanged, eraseNotebookSourceStateSubject, exportNotebookSourceState } from './notebooksService.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { declareSubjectExportExempt } from '../../host/subjectExport.js';

export const notebooksFeature: BackendFeature = {
  id: 'notebooks',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('notebooks', exportNotebookSourceState); // ADR 1227 P5
    // ADR 0820 §7 / G6 — this feature OWNS its chain-backed workflows (registered
    // in `features/index.ts`): every launch resolves 'notebooks' (toggle + plan).
    registerWorkflowsFeature(notebooksBuiltinWorkflows.map((w) => w.workflowId), 'notebooks');
    // CFP-1 — the Research Analyst's real chat tools (search / ask /
    // write-transformation), the ADR 0308 D2 feature-registered-builtin seam:
    // process-wide + inert until the researcher pack allowlists the ids; per-tenant
    // toggle + notebook-access honesty lives inside each tool's run().
    registerNotebooksAgentTools({ storage: deps.storage, hostSuite: deps.hostSuite });
    registerNotebooksRoutes(deps);
    // ADR 1103 D8 — the per-source levels + summaries go with their project, on both
    // delete doors (`deleteProject` runs every registered dependent first).
    registerSubjectDependent('project', 'notebookSourceState', {
      count: async (tenantId, subject) => countNotebookSourceState(tenantId, subject.id),
      purge: async (tenantId, subject) => purgeNotebookSourceState(tenantId, subject.id),
    });
    // ADR 1103 D7 — a deleted or revised source takes its derived state with it, so a
    // stale summary never keeps grounding the chat.
    onKnowledgeDocumentChanged('notebooks', onNotebookSourceChanged);
    // CHAN-F19 #8 (ADR 0464 §9) — the strict backstop: the seam above is best-effort,
    // so a DSAR also drops every summary whose source document is gone.
    registerSubjectEraser(eraseNotebookSourceStateSubject);
    declareSubjectExportExempt('eraseNotebookSourceStateSubject', 'not keyed by the subject: it deletes every summary whose source document is gone, so an export would hand one person summaries of other people\'s documents'); // ADR 1170 P2
  },
  // ctx.features.notebooks (ADR 0084 / ADR 0014) — list/get sources, list notes,
  // grounded search, per-source context levels (reads) + the narrow writes the
  // notebook chains make. ADR 1103 D2: it acts for the run's person through the same
  // rule as the HTTP door; a run with no person reads org-visible notebooks only and
  // writes nothing.
  surface: { id: 'notebooks', build: buildNotebooksSurface },
  toggleDefault: {
    id: 'notebooks',
    label: 'Research Notebooks',
    description: 'Notebooks over a project Subject — sources (KB), notes (memory), and grounded ask/search.',
    category: 'Studio',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'notebooks',
  },
  requiredPacks: [
    // READ-only node pack over ctx.features.notebooks (ADR 0084 Phase 3) — `ask`
    // (grounded retrieve + citations, context-level-filtered) + `search`. Write/AI
    // nodes are deferred to the Transformations phase.
    'feature.notebooks.nodes',
    // The grounded "ask over the notebook" agent the FE chat targets — the
    // notebooks Research Analyst (ADR 0084 Phase 4), tool-allowlisted to the
    // notebooks node pack above. The notebooks-surface analog of vendor.openwop-app.kb.agents
    // (distinct tooling); declaring its pack ensures it is present wherever
    // notebooks are enabled.
    'vendor.openwop-app.notebooks.agents',
    // ADR 0087 — the `notebooks.mcp.*` expose-tool workflows reference the
    // `core.openwop.mcp.expose-tool` node, so the core MCP pack must be present
    // (the static tools/list scan reads its config; a tools/call run executes it).
    'core.openwop.mcp',
    // ADR 0087 OQ-1 — the HITL-gated write workflows use `core.hitl.approval-request`
    // to suspend for a human decision before the write.
    'core.openwop.hitl',
  ],
};
