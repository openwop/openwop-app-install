/**
 * Palette catalog. One row per BuilderNodeKind. The `typeId` field is
 * the backend NodeModule id — see backend/.../bootstrap/nodes.ts for
 * registered modules. Adding a node type to the palette = adding a
 * row here + (optionally) a config-field block in Inspector.
 */

import type { BuilderNodeKind, NodeCategory, PortDef } from '../schema/workflow.js';

export interface ConfigField {
  key: string;
  label: string;
  /** Renders as the matching HTML control. 'textarea' is used for
   *  free-form text + any object/array JSON the user has to
   *  hand-author. 'checkbox' renders a boolean toggle. 'string-list'
   *  renders a one-per-line textarea that serializes to `string[]`
   *  (for JSON-Schema `{ type: 'array', items: { type: 'string' } }`
   *  shapes like `stopSequences`).
   *  'prompt-picker' stores a stringy PromptRef (`prompt:templateId@version`)
   *  per RFC 0027 and renders a dropdown sourced from the prompt library.
   *  'credential-picker' stores a credentialRef (e.g., `anthropic:prod`)
   *  and renders a dropdown sourced from `listStoredRefs()` filtered by
   *  the optional `credentialProvider` constraint. */
  kind:
    | 'text'
    | 'number'
    | 'textarea'
    | 'checkbox'
    | 'select'
    | 'string-list'
    | 'prompt-picker'
    | 'credential-picker'
    | 'provider-picker'
    | 'model-picker';
  placeholder?: string;
  /** For `kind: 'select'` (e.g. a JSON-Schema `enum`), the allowed
   *  values rendered as a dropdown. */
  options?: readonly { value: string; label: string }[];
  /** Default value used when a node of this kind is created. The
   *  shape depends on `kind`: scalar for text/number/checkbox/select,
   *  `string[]` for string-list, `unknown` (rendered as pretty-printed
   *  JSON in the textarea) for object/array shapes routed through
   *  `kind: 'textarea'`. */
  defaultValue?: string | number | boolean | readonly string[] | unknown;
  /** Help text shown beneath the input. */
  help?: string;
  /** When true, the inspector marks the field as required. */
  required?: boolean;
  /** JSON-Schema-derived validation hints. The Inspector forwards
   *  these to the matching HTML5 input attributes
   *  (`min` / `max` / `minlength` / `maxlength` / `pattern` / `step`)
   *  so the browser does the first-pass validation client-side. The
   *  backend MUST still validate the persisted workflow against the
   *  authoritative pack manifest schema — these hints are UX, not the
   *  contract. */
  min?: number;
  max?: number;
  step?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** For `kind: 'string-list'`, mirrors JSON-Schema `maxItems`. The
   *  Inspector blocks adding more entries when the line count would
   *  exceed it; rendered as a help-text hint. */
  maxItems?: number;
  /** For `kind: 'prompt-picker'`, constrains the picker to a single
   *  PromptTemplate kind (`system` / `user` / `few-shot` / `schema-hint`).
   *  Omitted = no filter. */
  promptKind?: 'system' | 'user' | 'few-shot' | 'schema-hint';
  /** For `kind: 'credential-picker'`, constrains the picker to refs
   *  whose `<provider>:` prefix matches. Omitted = show all refs. */
  credentialProvider?: string;
  /** For `kind: 'model-picker'` and `kind: 'credential-picker'`, names
   *  the SIBLING configField whose value drives the available options.
   *  Example: a `model-picker` with `dependsOn: 'provider'` reads
   *  `siblingConfig.provider` and only shows that provider's models.
   *  When the dependency-source field changes, the Inspector clears
   *  this field's value so a stale selection doesn't survive. */
  dependsOn?: string;
}

export interface NodeCatalogEntry {
  kind: BuilderNodeKind;
  /** Backend NodeModule typeId. */
  typeId: string;
  label: string;
  description: string;
  category: NodeCategory;
  /** Single-letter badge shown in palette + node header. */
  badge: string;
  /** Accent color used on the node's category stripe. Should be a CSS
   *  variable reference or an OKLCH literal so it themes with the
   *  warm-editorial palette per DESIGN.md §10. */
  accent: string;
  inputs: PortDef[];
  outputs: PortDef[];
  /** CC-BLD-1 — the output names the node's schema DECLARES (every
   *  `outputSchema.properties` key, required or not) and whether the schema is
   *  closed (`additionalProperties: false`). A pack with no output schema is
   *  `{ names: [], closed: false }`. Absent on curated static entries, whose
   *  `outputs` list is authoritative. */
  declaredOutputs?: { readonly names: readonly string[]; readonly closed: boolean };
  configFields: ConfigField[];
  /** Pack name (e.g., `core.openwop.flow`) when the node comes from a pack
   *  manifest. Absent for host-local nodes. Used by the palette to render
   *  collapsible pack sub-sections. */
  packName?: string;
  /** The version of this node type INSTALLED on the connected host (from the
   *  server catalog). Absent for static-only entries the host has not reported.
   *  ADR 0766 — the chain-pack export pins every reference to it. */
  version?: string;
  /** ADR 1254 §3.1 — the one-line card summary template from the pack's
   *  `x-summary`, rendered by `canvas/nodes/nodeSummary.ts` against the node's
   *  own config/inputs. Absent = no summary line. */
  summary?: string;
  /** Host surfaces the node's runtime needs (e.g. `host.kvStorage`).
   *  Absent or empty for pure data/control/flow nodes. */
  requiresHostSurfaces?: readonly string[];
  /** Subset of `requiresHostSurfaces` THIS host doesn't advertise.
   *  Non-empty means dragging the node onto the canvas still works,
   *  but executing it will fail with HOST_CAPABILITY_MISSING. Server-
   *  computed so the client doesn't have to cross-reference advertising. */
  missingHostSurfaces?: readonly string[];
  /** RFC 0031 §B. MODEL capabilities this node needs the active model to
   *  advertise in `capabilities.modelCapabilities.advertised[]`. Empty /
   *  absent = no model-capability requirements. Used by the Inspector
   *  to surface a gap chip when the host's modelCapabilities advertisement
   *  doesn't cover the required set; the host's runtime dispatch will
   *  either substitute (RFC 0031 §B step 3) or refuse with
   *  `model.capability.insufficient` (step 4). */
  requiredModelCapabilities?: readonly string[];
  /** Client-only canvas decoration — sticky notes, swimlane headers, etc.
   *  Persists to localStorage with the rest of the workflow but is stripped
   *  by `serializeWithIdMap` before the definition reaches the backend.
   *  Has no inputs/outputs, no execution semantics, and no preflight
   *  capability gating. Distinct CSS hook via `.builder-node-client-only`. */
  clientOnly?: boolean;
}

// ─── Catalog defaults discipline ──────────────────────────────────────
//
// Several `prompt-picker` configFields below set `defaultValue` to a
// specific prompt-library template ID (e.g., 'writer-system',
// 'chat-assistant-system'). When a user drags a fresh node from the
// palette, `defaultConfigFor()` in catalogRegistry.ts materializes
// these defaults into the new node's config.
//
// IMPORTANT: every `defaultValue` string that points at a prompt
// template MUST match a real `templateId` in
// `frontend/react/src/prompts/bundledPrompts.ts`
// (or whatever prompt library the host advertises). If the library
// drops or renames a template, every fresh node arrives pointing at
// a dead ref — the prompt-picker will show "unknown" silently.
//
// Current bindings:
//   chat.systemPromptRef     → 'chat-assistant-system'
//
// A build-time check at `scripts/check-prompt-ref-defaults.mjs`
// asserts every defaultValue exists in the prompt library so a stale
// binding fails CI rather than silently breaking the palette.
export const NODE_CATALOG: readonly NodeCatalogEntry[] = [
  {
    kind: 'noop',
    typeId: 'core.noop',
    label: 'Pass-through',
    description: 'Forwards inputs unchanged to outputs. Useful as a placeholder.',
    category: 'flow',
    badge: 'P',
    accent: 'var(--ink-3)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'any' }],
    configFields: [],
  },
  {
    kind: 'delay',
    typeId: 'core.delay',
    label: 'Delay',
    description: 'Sleeps for a fixed duration, then forwards inputs.',
    category: 'flow',
    badge: 'D',
    accent: 'var(--clay)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'any' }],
    configFields: [
      {
        key: 'durationMs',
        label: 'Duration (ms)',
        kind: 'number',
        defaultValue: 500,
        help: 'Clamped to 0–60000 by the backend.',
      },
    ],
  },
  // Walkthrough steps (ADR 0368 / 0378 P4).
  //
  // ADR 0435 added these because the builder resolved host-registered nodes
  // ONLY from this static catalog, so without them `deserialize` threw
  // errCantLoadNodeTypes and NO walkthrough could be opened at all.
  //
  // ADR 0440 P3 removed that dependency — the server catalog is now the
  // authority on existence, and these types resolve through it. They stay here
  // deliberately, in the overlay's NEW role: curated presentation. Via the
  // general path alone a walkthrough step renders as "Step" with no config
  // fields (the backend carries no metadata for local rows by design); these
  // entries restore the real label and the authorable actionId / narration /
  // hitl fields. `mergeWithStatic` composes them with the server's
  // host-surface facts, so nothing is lost either way.
  {
    // kind === typeId (the convention `catalogRegistry.toCatalogEntry` uses for
    // every dynamic entry); a hyphenated kind reads as a CSS class token to
    // check-orphan-classes and trips the unstyled-surface gate.
    kind: 'ui.walkthrough.step',
    typeId: 'ui.walkthrough.step',
    label: 'Walkthrough step',
    description: 'Spotlights a registered UI action and waits for the player to perform it. Mark a step HITL when the human must act (typing, choosing a file).',
    category: 'flow',
    badge: 'W',
    accent: 'var(--clay)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'any' }],
    configFields: [
      { key: 'actionId', label: 'Action id', kind: 'text', defaultValue: '', help: 'A semantic id from the walkthrough action registry, e.g. chat.composer.send-message.' },
      { key: 'narration', label: 'Narration', kind: 'text', defaultValue: '', help: 'Caption shown while the step runs. An i18n key in the walkthroughs namespace, or literal text.' },
      { key: 'hitl', label: 'Wait for the human', kind: 'checkbox', defaultValue: false, help: 'Pause until the real user performs this step themselves.' },
    ],
  },
  {
    // ADR 0785 P5/D7 — an IN-TREE node (no pack manifest: a pack would ship an
    // index.mjs that could overwrite the registered executor). Without this row the
    // palette showed it as a bare "Task" with no form.
    kind: 'claude-code.task',
    typeId: 'claude-code.task',
    label: 'Ask Claude Code',
    description: 'Hands a coding task to your own Claude Code, on a device you have allowed to take workflow tasks, and waits for its result. It works in the folder the companion was started in and may change files there.',
    category: 'ai',
    badge: 'CC',
    accent: 'var(--clay)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'any' }],
    configFields: [
      { key: 'prompt', label: 'Task', kind: 'text', defaultValue: '', help: 'What Claude Code should do, in plain language. An upstream value named prompt overrides it.' },
      { key: 'maxTurns', label: 'Max turns', kind: 'number', defaultValue: 30, help: 'Upper bound on Claude Code\'s steps for this task (max 100).' },
      { key: 'deadlineMinutes', label: 'Deadline (minutes)', kind: 'number', defaultValue: 30, help: 'Stops waiting after this long (max 120). A task cut off mid-way ends as maybe_executed and is never retried automatically.' },
    ],
  },
  {
    // CC-SEO-1 — `core.email.draft` / `core.email.send` are IN-TREE nodes
    // (bootstrap/nodes.ts, no pack manifest), so the server catalog carries no
    // configSchema and the inspector rendered NO fields, while the executor
    // requires `to` and `subject`. A chain step shipped with an empty config could
    // not be repaired in the builder. These rows give them a form (ADR 0785's
    // precedent for in-tree nodes). Keys mirror parseEmailConfig.
    kind: 'core.email.draft',
    typeId: 'core.email.draft',
    label: 'Email draft',
    description: 'Saves an email as a draft in your connected Outlook or Gmail mailbox. Nothing is sent.',
    category: 'integration',
    badge: 'E',
    accent: 'var(--cat-integration)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'object' }],
    configFields: [
      { key: 'to', label: 'To', kind: 'string-list', defaultValue: [], help: 'One recipient address per line. Required.' },
      { key: 'subject', label: 'Subject', kind: 'text', defaultValue: '', help: 'Required. An upstream value named subject is used when this is empty.' },
      { key: 'body', label: 'Body', kind: 'textarea', defaultValue: '', help: 'An upstream value named body is used when this is empty.' },
      {
        key: 'bodyFormat', label: 'Body format', kind: 'select', defaultValue: 'Text',
        options: [{ value: 'Text', label: 'Plain text' }, { value: 'HTML', label: 'HTML' }],
        help: 'How the body is sent.',
      },
      {
        key: 'connectorId', label: 'Mailbox', kind: 'select', defaultValue: 'microsoft-graph',
        options: [{ value: 'microsoft-graph', label: 'Microsoft Outlook' }, { value: 'gmail', label: 'Gmail' }],
        help: 'Which connected mailbox to use. You are asked to connect it on the first run if it is not connected.',
      },
    ],
  },
  {
    kind: 'core.email.send',
    typeId: 'core.email.send',
    label: 'Send email',
    description: 'Sends an email from your connected Outlook or Gmail mailbox after a person approves it.',
    category: 'integration',
    badge: 'E',
    accent: 'var(--cat-integration)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'object' }],
    configFields: [
      { key: 'to', label: 'To', kind: 'string-list', defaultValue: [], help: 'One recipient address per line. Required.' },
      { key: 'subject', label: 'Subject', kind: 'text', defaultValue: '', help: 'Required. An upstream value named subject is used when this is empty.' },
      { key: 'body', label: 'Body', kind: 'textarea', defaultValue: '', help: 'An upstream value named body is used when this is empty.' },
      {
        key: 'bodyFormat', label: 'Body format', kind: 'select', defaultValue: 'Text',
        options: [{ value: 'Text', label: 'Plain text' }, { value: 'HTML', label: 'HTML' }],
        help: 'How the body is sent.',
      },
      {
        key: 'connectorId', label: 'Mailbox', kind: 'select', defaultValue: 'microsoft-graph',
        options: [{ value: 'microsoft-graph', label: 'Microsoft Outlook' }, { value: 'gmail', label: 'Gmail' }],
        help: 'Which connected mailbox to use. You are asked to connect it on the first run if it is not connected.',
      },
    ],
  },
  {
    kind: 'ui.walkthrough.checkpoint',
    typeId: 'ui.walkthrough.checkpoint',
    label: 'Walkthrough checkpoint',
    description: 'Waits for an expected app condition before continuing — the honest "did that actually work?" gate between steps.',
    category: 'flow',
    badge: 'C',
    accent: 'var(--color-success)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'any' }],
    configFields: [
      { key: 'expect', label: 'Expected condition', kind: 'text', defaultValue: '', help: 'A checkpoint id from the walkthrough action registry, e.g. campaign-studio.brief-exists.' },
      { key: 'narration', label: 'Narration', kind: 'text', defaultValue: '', help: 'Caption shown while the checkpoint waits.' },
    ],
  },
  {
    kind: 'uppercase',
    typeId: 'local.openwop-app.uppercase',
    label: 'Uppercase',
    description: 'Reads inputs.text and emits outputs.text uppercased.',
    category: 'data',
    badge: 'U',
    accent: 'var(--color-success)',
    inputs: [{ name: 'text', type: 'string' }],
    outputs: [{ name: 'text', type: 'string' }],
    configFields: [],
  },
  {
    kind: 'image-emit',
    typeId: 'local.openwop-app.image-emit',
    label: 'Emit image',
    description: 'Stores an image in the host media store and emits a media.image envelope referencing it by tenant-scoped URL. Demonstrates the media-serving + rendering rails.',
    category: 'ai',
    badge: 'I',
    accent: 'var(--clay)',
    inputs: [{ name: 'contentBase64', type: 'string' }],
    outputs: [{ name: 'image', type: 'object' }],
    configFields: [],
  },
  {
    kind: 'memory-write',
    typeId: 'local.openwop-app.memory-write',
    label: 'Write memory',
    description: 'Writes a tenant memory entry and emits a node-attributed memory.written event. Demonstrates the write-attribution rail — the entry shows up in the run\'s memory ledger tagged with the writing node, and the timeline marks the write.',
    category: 'data',
    badge: 'M',
    accent: 'var(--clay)',
    inputs: [{ name: 'note', type: 'string' }],
    outputs: [{ name: 'memoryId', type: 'string' }],
    configFields: [],
  },
  {
    kind: 'approval',
    typeId: 'core.approvalGate',
    label: 'Approval gate',
    description: 'Suspends the run for human approval. Resumes on resolve.',
    category: 'control',
    badge: 'A',
    accent: 'var(--color-warning)',
    inputs: [{ name: 'in', type: 'any' }],
    outputs: [{ name: 'out', type: 'any' }],
    configFields: [
      {
        key: 'prompt',
        label: 'Prompt shown to approver',
        kind: 'textarea',
        defaultValue: 'Please approve to continue.',
      },
      {
        // ADR 0075 §D8 — name WHO may approve. Subject refs (e.g. `user:alice`);
        // empty ⇒ an open gate (any authenticated reviewer). Forwarded into
        // interrupt.data.approverRefs and enforced for quorum gates (ADR 0070).
        // Group/role routing on this interrupt path is RFC 0104 (Phase 2).
        key: 'approverRefs',
        label: 'Eligible approvers (one subject ref per line)',
        kind: 'string-list',
        placeholder: 'user:alice',
        help: 'Who may approve. Leave empty for an open gate (any authenticated reviewer). For a quorum, also set Required approvals.',
      },
      {
        // ADR 0075 / RFC 0104 — approve by GROUP. Resolved live to the group's
        // members (in the run's org) at decision time. Run-create rejects if the
        // group resolves to nobody.
        key: 'approverGroupRefs',
        label: 'Approver groups (one group id per line)',
        kind: 'string-list',
        placeholder: 'grp-finance-approvers',
        help: 'Anyone in these accessControl groups may approve. Resolved against the run’s org; the run is rejected at start if a group has no members.',
      },
      {
        // ADR 0075 / RFC 0104 — approve by ROLE (built-in or custom).
        key: 'approverRoleRefs',
        label: 'Approver roles (one role id per line)',
        kind: 'string-list',
        placeholder: 'controller',
        help: 'Anyone holding these roles (directly or via a group) may approve. Resolved against the run’s org.',
      },
      {
        key: 'requiredApprovals',
        label: 'Required approvals',
        kind: 'number',
        defaultValue: 1,
        min: 1,
        help: '1 = single sign-off. >1 = quorum: that many distinct eligible approvers must approve.',
      },
      {
        key: 'rejectionPolicy',
        label: 'Rejection policy',
        kind: 'select',
        defaultValue: 'any',
        options: [
          { value: 'any', label: 'Any rejection fails the gate' },
          { value: 'majority', label: 'Majority must reject' },
        ],
        help: 'How rejections fail a quorum gate. Ignored for single sign-off.',
      },
    ],
  },
  {
    kind: 'chat',
    typeId: 'vendor.openwop-app.chat-responder',
    label: 'AI (LLM)',
    description: 'Calls a real LLM. Defaults to the managed openwop-free tile; pick a stored key in the Inspector to use your own provider.',
    category: 'ai',
    badge: 'AI',
    accent: 'var(--color-ai)',
    inputs: [
      { name: 'prompt', type: 'string' },
      { name: 'messages', type: 'object' },
    ],
    outputs: [{ name: 'completion', type: 'string' }],
    // ConfigField order is UX-driven: provider first so the picker
    // reads top-to-bottom; model/credentialRef below since they
    // semantically depend on provider. The `dependsOn` lookup
    // resolves against the same node.config object regardless of
    // catalog order — render-order is not load-bearing.
    //
    // The backend chat-responder reads `provider`/`model`/`credentialRef`
    // from config FIRST and falls back to inputs (see
    // `chatSessionsResponderNode` in nodes.ts).
    configFields: [
      {
        key: 'provider',
        label: 'Provider',
        kind: 'provider-picker',
        help: 'Which LLM provider this node calls. Determines the model + credential candidates below.',
      },
      {
        key: 'model',
        label: 'Model',
        kind: 'model-picker',
        dependsOn: 'provider',
        help: 'Specific model id from the chosen provider. Cleared when the provider changes.',
      },
      {
        key: 'credentialRef',
        label: 'API key',
        kind: 'credential-picker',
        dependsOn: 'provider',
        help: 'Which stored key this node uses to call the LLM. Manage keys at /keys. Filtered to keys matching the chosen provider.',
      },
      {
        key: 'systemPrompt',
        label: 'System prompt',
        kind: 'textarea',
        help: 'Plain text shown to the LLM as the system role. Takes precedence over the PromptRef below.',
      },
      {
        key: 'systemPromptRef',
        label: 'System prompt (template)',
        kind: 'prompt-picker',
        promptKind: 'system',
        defaultValue: 'chat-assistant-system',
        help: 'PromptRef. Resolved + prepended to the messages array server-side before the LLM dispatch.',
      },
      {
        key: 'userPromptRef',
        label: 'User prompt template',
        kind: 'prompt-picker',
        promptKind: 'user',
        help: 'Optional. When set, the resolved template wraps the most-recent user message at dispatch time.',
      },
    ],
    requiredModelCapabilities: ['structured-output'],
  },
  {
    // Sticky note — canvas annotation, persists to localStorage, never
    // executes. `clientOnly: true` strips it from the serialized definition
    // sent to the backend, so it doesn't need a corresponding NodeModule
    // and won't trip the serializer's reachability check.
    kind: 'sticky-note',
    typeId: 'local.sticky-note',
    label: 'Sticky note',
    description: 'A canvas annotation for documentation. Never executes; not sent to the backend.',
    category: 'control',
    badge: 'N', // letter token like the rest — emoji-as-icon is banned (§5.2 / BLD-3)
    accent: 'var(--ink-3)',
    inputs: [],
    outputs: [],
    configFields: [
      {
        key: 'content',
        label: 'Note',
        kind: 'textarea',
        defaultValue: 'New note',
        help: 'Visible on the canvas; reviewers / collaborators see it but it never runs.',
      },
    ],
    clientOnly: true,
  },
];

