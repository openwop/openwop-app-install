/**
 * Builder state. One zustand store per BuilderTab mount.
 *
 * Holds the graph (nodes/edges), the currently selected node, and a
 * fixed-depth snapshot stack for undo/redo. Persists the active
 * workflow's nodes/edges to localStorage on every change (debounced
 * implicitly by react batching).
 *
 * v1 undo strategy: deep-copy snapshots of {nodes, edges} on every
 * mutation, capped at HISTORY_MAX. Cheap at <100 nodes; revisit if
 * users hit the cap.
 */

import { sameSourceBinding } from '../schema/sourceOutput.js';
import { applyEditOpsToGraph, type EditOp } from '../pair/suggestionModel.js';
import { create, type StateCreator } from 'zustand';
import type { RunEventDoc } from '@openwop/openwop';
import type { BuilderEdge, BuilderNode, SavedWorkflow } from '../schema/workflow.js';
import { catalogEntry, defaultConfigFor } from '../palette/catalogRegistry.js';
import { upsertSavedWorkflow, deleteSavedWorkflow } from '../persistence/localStore.js';
import { saveWorkflow as saveBackendWorkflow } from '../persistence/backendStore.js';
import { serializeWorkflow } from '../schema/serialize.js';
import { BuilderEditorMetadataError } from '../persistence/editorMetadata.js';
import { definitionMetadataFor } from '../persistence/definitionMetadata.js';
import { SyncFailureError } from '../../client/config.js';
import { toast } from '../../ui/toast.js';

// ADR 0163 Phase 3 — write-through to the backend ownership index, DEBOUNCED so
// canvas edits don't POST on every keystroke. localStorage stays the immediate
// (synchronous) write; the backend sync trails the last edit by ~1.5s.
//
// ADR 0434 Phase 1 — the autosave OUTCOME is now recorded. `saveWorkflow` used
// to swallow every backend failure, so a 401/429 left the workflow in this
// browser alone while the canvas looked saved; the user learned about it on a
// different machine, as missing work. The write still cannot be made to
// succeed offline — but it can stop LYING about it, which is the whole fix.
let backendSyncTimer: ReturnType<typeof setTimeout> | undefined;
/** ADR 0770 D6 — the workflow the pending debounced save belongs to, so a
 *  switch/unload can FLUSH it instead of silently dropping the last 1.5s. */
let pendingSync: SavedWorkflow | undefined;
/** ADR 0474 (review M4) — a pending debounced autosave firing AFTER a
 *  restore/import reload would silently overwrite the just-loaded head with
 *  the pre-reload snapshot. `loadFromSaved` cancels it for the SAME workflow. */
/** ADR 0773 G-10d — while a live room is attached, the collab adapter registers
 *  its graph flush here so a KEPT suggestion reaches the room immediately: one
 *  keep = one room write (= one `Y.UndoManager` step), never merged into the
 *  adapter's 300 ms debounce with whatever the person does next. */
let activeCollabFlush: (() => void) | null = null;
export function setActiveCollabFlush(fn: (() => void) | null): void { activeCollabFlush = fn; }

export function cancelPendingBackendSync(): void {
  if (backendSyncTimer) { clearTimeout(backendSyncTimer); backendSyncTimer = undefined; }
  pendingSync = undefined;
}

/**
 * ADR 0770 D6 (`WBWF-12`) — send the pending debounced save NOW. Used when the
 * builder switches to another workflow (the old code CANCELLED it, losing up to
 * 1.5s of edits) and on `pagehide` (`keepalive`, so the request outlives the
 * page; bodies are capped near 64 KB, so a very large definition still relies on
 * the local cache — ADR 0770 open question 2). A no-op when nothing is pending.
 */
export function flushPendingBackendSync(opts: { keepalive?: boolean } = {}): void {
  const wf = pendingSync;
  if (!wf) return;
  cancelPendingBackendSync();
  void runBackendSync(wf, opts);
}

function scheduleBackendSync(wf: SavedWorkflow): void {
  // ADR 0481 §4 — while a collab room is live it is the head's ONLY writer
  // (REST saves return 409 workflow_room_live): the debounced autosave
  // short-circuits; leaving the session triggers the one catch-up sync.
  if (useBuilderStore.getState().collabLive) return;
  if (backendSyncTimer) clearTimeout(backendSyncTimer);
  pendingSync = wf;
  backendSyncTimer = setTimeout(() => {
    backendSyncTimer = undefined;
    pendingSync = undefined;
    void runBackendSync(wf);
  }, 1500);
}

/**
 * grade-code WBCD-5 — the builder's definition writes run ONE AT A TIME. The
 * autosave, the flush on switch, and the Run / debug lanes' registers each read
 * the current `baseRevision` and POST with it; overlapping, the second carried
 * the base the first had just moved, and the user's own save came back as a
 * false "someone else saved" 409. Each write reads the base INSIDE its turn.
 */
let writeChain: Promise<unknown> = Promise.resolve();
export function enqueueBuilderWrite<T>(fn: () => Promise<T>): Promise<T> {
  const turn = writeChain.then(fn, fn);
  writeChain = turn.catch(() => undefined);
  return turn;
}

/**
 * ADR 0789 — the canvas exactly as it was loaded (its wire serialization), so a
 * save or Run of an UNTOUCHED workflow can say so (`X-OpenWOP-Canvas-Pristine`).
 * The server needs it for shared (seeded) workflows: the serializer normalises
 * defaults it cannot reproduce, so without the marker the first Run of an
 * untouched seeded workflow would fork it.
 */
let pristineCanvas: { id: string; json: string } | undefined;
function wireJsonOf(wf: SavedWorkflow): string | undefined {
  try {
    // Layout is not content (ADR 0770 D4 — `position` is stripped from both host
    // hashes), so a drag alone never makes a seeded workflow fork.
    const def = serializeWorkflow(wf);
    const nodes = def.nodes.map(({ position: _position, ...rest }) => rest);
    return JSON.stringify({ def: { ...def, nodes }, metadata: definitionMetadataFor(wf) });
  } catch {
    return undefined; // unserializable ⇒ never "pristine"
  }
}
export function isCanvasPristine(wf: SavedWorkflow): boolean {
  if (!pristineCanvas || pristineCanvas.id !== wf.id) return false;
  const json = wireJsonOf(wf);
  return json !== undefined && json === pristineCanvas.json;
}

/**
 * ADR 0789 — the id the builder most recently adopted from a fork, so the route
 * layer (`BuilderTab`) can follow it to `/builder/<fork>` WITHOUT reloading the
 * canvas from the server (a reload would drop edits made since that save).
 */
let adoptedForkId: string | undefined;
export function consumeAdoptedFork(workflowId: string): boolean {
  if (adoptedForkId !== workflowId) return false;
  adoptedForkId = undefined;
  return true;
}

/**
 * ADR 0789 — the server forked this canvas's shared (seeded) workflow onto the
 * tenant's own id: every later save, run and debug session must use the FORK.
 * The shared id is no longer this tenant's (a save under it would 404), so the
 * store, the local cache and any pending debounced save all move to the new id.
 * A no-op when the store has already left `from`.
 */
/**
 * ADR 0789 — shared id → the fork it was adopted into. A write that was already
 * QUEUED (serialized under the shared id) when the fork landed must send the
 * fork's id: the tenant no longer owns the shared one, so posting it would 404
 * and the edits it carries would never reach the server.
 */
const forkAliases = new Map<string, string>();
export function resolveForkAlias(workflowId: string): string {
  return forkAliases.get(workflowId) ?? workflowId;
}

export function adoptForkedWorkflow(from: string, to: string, revision?: string, repointFailed = false): void {
  if (from !== to) forkAliases.set(from, to);
  if (from === to || useBuilderStore.getState().workflowId !== from) return;
  const hadPending = pendingSync?.id === from;
  cancelPendingBackendSync();
  deleteSavedWorkflow(from);
  adoptedForkId = to;
  useBuilderStore.setState({ workflowId: to, ...(revision ? { baseRevision: revision } : {}) });
  // Re-write the local cache under the fork, and re-arm a save that was pending
  // under the shared id so it lands on the fork instead of 404ing.
  const s = useBuilderStore.getState();
  if (hadPending) s.persist();
  else upsertSavedWorkflow(s.snapshot());
  toast.info(i18n.t('builder:forkedSharedWorkflow'));
  // The fork landed, but a linked schedule/card/… could not be moved to it and
  // still runs the original: say so rather than let it drift silently.
  if (repointFailed) toast.warning(i18n.t('builder:forkRepointFailed'));
}

/**
 * ADR 0789 — after a History-drawer restore: a restore of a SHARED (seeded)
 * workflow forked it server-side, so adopt the fork (store, cache, URL) exactly as
 * the autosave does. Returns the id the canvas must reload — the fork, never the
 * shared original (which the tenant no longer owns; a walkthrough's is not even
 * readable to it).
 */
export function adoptRestoreOutcome(
  workflowId: string,
  outcome: { workflowId?: string; forkedFrom?: string; revision?: string; repointFailed?: string[] },
): string {
  if (outcome.forkedFrom && outcome.workflowId && outcome.workflowId !== workflowId) {
    adoptForkedWorkflow(workflowId, outcome.workflowId, outcome.revision, (outcome.repointFailed?.length ?? 0) > 0);
    return outcome.workflowId;
  }
  return workflowId;
}

function runBackendSync(wf: SavedWorkflow, opts: { keepalive?: boolean; overwrite?: boolean } = {}): Promise<void> {
  return enqueueBuilderWrite(() => runBackendSyncNow(wf, opts));
}

async function runBackendSyncNow(queued: SavedWorkflow, opts: { keepalive?: boolean; overwrite?: boolean }): Promise<void> {
  // ADR 0789 — queued under a shared id that has since forked: send the fork.
  const aliased = resolveForkAlias(queued.id);
  const wf = aliased === queued.id ? queued : { ...queued, id: aliased };
  // ADR 0770 D5 — save against the head this canvas was loaded from. A flush of
  // a workflow the store has already LEFT carries its own id; the base is only
  // meaningful for the workflow the store currently holds.
  const state = useBuilderStore.getState();
  const baseRevision = !opts.overwrite && state.workflowId === wf.id ? state.baseRevision : undefined;
  try {
    const outcome = await saveBackendWorkflow(wf, {
      ...(baseRevision ? { baseRevision } : {}),
      ...(isCanvasPristine(wf) ? { pristine: true } : {}),
      ...(opts.keepalive ? { keepalive: true } : {}),
    });
    const storeId = useBuilderStore.getState().workflowId;
    if (storeId !== wf.id && storeId !== queued.id) return; // a flush for a workflow we left
    if (storeId === queued.id && wf.id !== queued.id) {
      // Sent under an alias (the store still shows the shared id): adopt the fork.
      adoptForkedWorkflow(queued.id, wf.id, outcome.revision, outcome.repointFailed === true);
    } else if (outcome.forkedFrom && outcome.workflowId && outcome.workflowId !== wf.id) {
      adoptForkedWorkflow(wf.id, outcome.workflowId, outcome.revision, outcome.repointFailed === true);
    }
    // Grade-pass (UX): resolve ids to the LABELS the author saw on canvas.
    // Node ids are `n_<8 hex>` — opaque tokens a user has never seen, for a
    // node that is now deleted and so can't be looked up. `wf` is the
    // pre-save snapshot, which still contains the removed node.
    const labelById = new Map(wf.nodes.map((n) => [n.id, n.name]));
    useBuilderStore.setState({
      syncState: 'synced',
      removedReferencedNodeIds: (outcome.removedReferencedNodeIds ?? []).map((id) => labelById.get(id) ?? id),
      // The persisted head is the next save's base (absent offline — keep ours).
      ...(outcome.revision ? { baseRevision: outcome.revision } : {}),
    });
  } catch (err) {
    const storeId = useBuilderStore.getState().workflowId;
    if (storeId !== wf.id && storeId !== queued.id) {
      // grade-code WBCD-6 — a flushed save for a workflow the user has LEFT
      // failed; its banner is gone with it, so say so here instead of dropping it.
      toast.error(i18n.t('builder:syncFlushFailed', { name: wf.name }));
      return;
    }
    // A REFUSED write (offline is swallowed inside saveWorkflow and resolves).
    // Never rethrow from a timer — that is an unhandled rejection, which is
    // just a louder way to lose the signal.
    useBuilderStore.setState({
      syncState: 'failed',
      // Grade-pass: the save did NOT land, so a "steps were removed"
      // notice would contradict the failure banner directly above it.
      removedReferencedNodeIds: [],
      // Conditional spread, not an explicit `undefined` — the project runs
      // `exactOptionalPropertyTypes`.
      ...(err instanceof SyncFailureError
        ? { syncFailureStatus: err.status, syncFailureReason: err.reason }
        : err instanceof BuilderEditorMetadataError ? { syncFailureReason: err.reason } : {}),
    });
  }
}

/** ADR 0770 D5 — "Keep mine" on a `workflow_head_moved` conflict: resend the
 *  canvas WITHOUT a precondition (a deliberate overwrite of the newer head) and
 *  adopt the revision it produces. */
export function overwriteWithCanvas(): void {
  const s = useBuilderStore.getState();
  if (!s.workflowId || s.syncState !== 'failed') return; // grade-ux WBUX-5: once only
  cancelPendingBackendSync();
  s.persist();
  const wf = pendingSync;
  cancelPendingBackendSync();
  if (!wf) return;
  // Leave the conflict state at once so the banner closes (and a second click
  // cannot send a second overwrite); the result lands as synced or failed.
  useBuilderStore.setState({ syncState: 'pending' });
  void runBackendSync(wf, { overwrite: true });
}
import i18n from '../../i18n/index.js';
import { isInterruptResolvedEvent } from '../../chat/lib/interruptResolvedEvent';

const HISTORY_MAX = 30;

/**
 * One clipboard/paste entry: a WHOLE node minus the two things paste mints
 * itself — `id`, and `position` (replaced by the group-relative `dx`/`dy`).
 *
 * H37 — this used to be an inline structural type enumerating
 * `kind/name/config/inputs`, duplicated in `nodeClipboard.ts`. Two lists of
 * field names, neither of which knew about `outputRole` (RFC 0065 / ADR 0440
 * P1), so copy/paste dropped it. Derived from `BuilderNode` and declared ONCE
 * so the next field is covered by construction.
 */
export type PasteNodeEntry = Omit<BuilderNode, 'id' | 'position'> & { dx: number; dy: number };

/**
 * Compile-time ratchet for the line above. `PasteNodeEntry` being an `Omit`
 * today is not the guarantee — somebody re-narrowing it to a hand-written list
 * is exactly the regression, and it would be SILENT: `copySelection` builds
 * entries by spreading a node, and a wider object is freely assignable to a
 * narrower parameter type, so `tsc` and every runtime test stay green while
 * the declared contract quietly stops covering the node. MEASURED: restoring
 * the narrow inline type left `tsc --noEmit` at exit 0 and all 8 behavioural
 * tests passing. This fails the build instead, naming the uncovered field.
 */
type _UncoveredNodeFields = Exclude<keyof Omit<BuilderNode, 'id' | 'position'>, keyof PasteNodeEntry>;
const _pasteEntryCoversEveryNodeField: [_UncoveredNodeFields] extends [never] ? true : _UncoveredNodeFields = true;
void _pasteEntryCoversEveryNodeField;

/** Undo/redo scope (DEF-6, deliberate): snapshots cover the GRAPH (nodes +
 *  edges) only. Workflow-level fields — `name`, `defaultInputs`,
 *  `inputSchema` — are text inputs with native per-field editing; putting
 *  every keystroke on the undo stack would bury graph operations. ⌘Z inside
 *  the field is the text-level undo. */
interface Snapshot {
  nodes: BuilderNode[];
  edges: BuilderEdge[];
}

/** Per-node live status painted onto the canvas during a run overlay. */
export type NodeRunStatus = 'running' | 'completed' | 'failed' | 'suspended';

/** ADR 0476/0482/1254 — what the canvas heat numbers mean: failed-run counts,
 *  the latest run's per-node USD, or the in-flight runs at each node now. */
export type HeatMode = 'failures' | 'cost' | 'population';

/** Terminal status of the overlaid run itself, for the canvas banner. */
export type OverlayRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

/** §7.9 canon / CV-17 — per-node run detail for the run drawer: counts stay
 *  on nodes (nodeStatus), payloads live in the drawer. */
export interface NodeRunDetail {
  status: NodeRunStatus;
  /** Wire timestamp of the latest transition. */
  at: string;
  /** The latest terminal node event's payload (node.completed output /
   *  node.failed error envelope) — rendered in the drawer, never on canvas. */
  payload?: unknown;
}

export interface RunOverlay {
  runId: string;
  /** Backend node.nodeId → builder BuilderNode.id, from serializeWithIdMap. */
  backendIdToBuilder: Record<string, string>;
  /** builder BuilderNode.id → live status. */
  nodeStatus: Record<string, NodeRunStatus>;
  /** builder BuilderNode.id → drawer detail (CV-17; additive beside
   *  nodeStatus so the canvas paint path is untouched). */
  nodeDetail: Record<string, NodeRunDetail>;
  runStatus: OverlayRunStatus;
}

/** ADR 0481 D5 — one live-session peer as the canvas sees it: identity +
 *  which nodes they have selected. `color` is a design-token `var(--…)`
 *  reference (never a raw literal — the tsx-color-literals gate). */
export interface CollabPeerMarker {
  clientId: number;
  name: string;
  color: string;
  selectedNodeIds: string[];
}

/** ADR 0475 — one debug pin as the BUILDER sees it: keyed by builder node id
 *  (the canvas/inspector space), carrying the backend node id for the API. */
export interface DebugPinEntry {
  backendNodeId: string;
  output: Record<string, unknown>;
  sourceRunId?: string;
}

/** ADR 0475 — the builder's debug session: draft-side pinned node outputs.
 *  Ephemeral in the store (the pins themselves persist server-side); never
 *  snapshotted (undo/redo) or written to localStorage. */
export interface DebugSession {
  /** builder BuilderNode.id → pin. */
  pins: Record<string, DebugPinEntry>;
  /** The failed run this session was prefetched from, when it was. */
  sourceRunId?: string;
}

export interface BuilderState {
  workflowId: string;
  name: string;
  defaultInputs: string;
  /** RFC 0124 variable declarations + bare-param aliases, carried VERBATIM.
   *  Not builder-edited — but the store is on the path between load and save,
   *  so omitting them here drops them on every autosave, Run and export.
   *  `snapshot()`'s own comment records the same class being fixed once already
   *  for `lifecycle`/`metadata`; this is the third recurrence in this function. */
  variables?: unknown;
  configurableSchema?: unknown;
  /** Raw JSON string for `definition.inputSchema` (ADR 0197); '' = none.
   *  Kept as the author typed it — serialize publishes it only once it
   *  parses to an object, so a half-typed draft never clobbers a run. */
  inputSchema: string;
  nodes: BuilderNode[];
  edges: BuilderEdge[];
  /** The "primary" selected node — drives the single-node Inspector
   *  editor. Non-null only when exactly one node is selected. */
  selectedNodeId: string | null;
  /** Full multi-selection set (box-select / shift-click). Group ops
   *  (delete / duplicate / align) act on this. */
  selectedNodeIds: string[];
  selectedEdgeId: string | null;
  past: Snapshot[];
  future: Snapshot[];

  /** ADR 0960 D3 — true only on a `createReadOnlyBuilderStore` instance: the
   *  canvas disables every edit affordance. The builder's own store is false. */
  readOnly: boolean;

  /** Live run overlay. Null when no run is being watched. Ephemeral —
   *  never snapshotted (undo/redo) or persisted to localStorage. */
  overlay: RunOverlay | null;
  /** ADR 0475 — the debug session (pinned node outputs). Null when none. */
  debugSession: DebugSession | null;
  /** ADR 0476 — failure-heatmap counts (builder node id → failed-run count in
   *  the stats window). Null when the heatmap is off. Ephemeral.
   *  ADR 0482 §6 — the SAME slice carries the cost heatmap: `failureHeatMode`
   *  says what the numbers mean ('failures' = counts over the stats window;
   *  'cost' = the LATEST terminal run's per-node USD from its costByNode stamp).
   *  ADR 1254 P1 — and 'population' = the in-flight runs at each node now
   *  ("here now"), for the head revision. One vocabulary at a time. */
  failureHeat: Record<string, number> | null;
  failureHeatMode: HeatMode;
  /** ADR 0481 §4 — true while a multiplayer room owns this workflow's head:
   *  the debounced backend autosave is SUSPENDED (the room's derive writes
   *  the head). Ephemeral — never snapshotted or persisted. */
  collabLive: boolean;
  /** ADR 0481 D5 — peers in the live session (toolbar chip + node markers).
   *  Null when no session. Ephemeral. */
  collabPeers: CollabPeerMarker[] | null;
  /** ADR 0369 — the loaded workflow's lifecycle (transient = unpromoted draft). */
  lifecycle: SavedWorkflow['lifecycle'];
  /** ADR 0440 P1 — the loaded definition's metadata, carried VERBATIM through
   *  load→persist for the same reason `lifecycle` is: the debounced autosave
   *  rewrites the whole definition, so any key the store drops is ERASED. This
   *  held `walkthrough: true`, whose loss silently un-registered a walkthrough
   *  from `ctx.features.walkthroughs.listWalkthroughs`. Builder-owned keys
   *  (`name`, `lifecycle`) are NOT here — they overlay on save. */
  metadata: SavedWorkflow['metadata'];
  /** ADR 0440 P2 — the steps this save dropped that a RUN actually recorded,
   *  as the LABELS the author saw on canvas (resolved from the pre-save
   *  snapshot; falls back to the raw id if the node is somehow absent). The
   *  write is allowed — refusing it would make deleting a node from a workflow
   *  that has ever run impossible — so the author is told instead, because
   *  those runs' recorded outcomes no longer map on `:fork`. */
  removedReferencedNodeIds: string[];
  /** ADR 0434 — outcome of the last debounced backend autosave.
   *  `'synced'` the server confirmed it · `'failed'` the server REFUSED it
   *  (the edit exists only in this browser) · `'pending'` nothing saved yet.
   *  Offline is deliberately NOT `'failed'`: the local cache is authoritative
   *  then and the next save reconciles. */
  syncState: 'pending' | 'synced' | 'failed';
  /** HTTP status behind a `'failed'` sync, so the UI can distinguish
   *  "sign in again" (401/403) from "slow down" (429) from a server fault. */
  syncFailureStatus?: number;
  /** Domain reason behind a `'failed'` sync (the ADR 0143 error envelope's
   *  `details.reason`, threaded through `SyncFailureError.reason`) — lets the
   *  banner branch a 409 `workflow_room_live` (a state, not a fault) away
   *  from genuine refusals. Explicit `| undefined` so a reason-less failure
   *  CLEARS a stale one under `exactOptionalPropertyTypes`. */
  syncFailureReason?: string | undefined;
  /** ADR 0770 D5 — the revision of the head this canvas was loaded from (or last
   *  saved), sent as `If-Match` so a head that moved elsewhere is refused 409
   *  instead of silently overwritten. `undefined` = no precondition (unknown
   *  head, a brand-new workflow, or just after a collab room ended). */
  baseRevision: string | undefined;

  loadFromSaved(wf: SavedWorkflow): void;
  /** ADR 0770 D5 — adopt the head revision read at load (or returned by a rollback). */
  setBaseRevision(revision: string | undefined): void;
  setName(name: string): void;
  setDefaultInputs(value: string): void;
  setInputSchema(value: string): void;
  selectNode(id: string | null): void;
  /** Replace the multi-selection set (derived from xyflow's applied
   *  selection). Sets `selectedNodeId` to the sole member when exactly
   *  one is selected, else null. */
  setSelection(ids: string[]): void;
  /** E.1 — a canvas-side "Connect…" affordance asks the Inspector's
   *  NodeConnections section to scroll into view + take focus. Monotonic
   *  nonce; 0 = never requested. */
  connectionsFocusRequest: number;
  requestConnectionsFocus(): void;
  /** Keyboard node-search-and-place (UX_UPGRADE-workflows-builder P2, the n8n
   *  Tab-to-search parity): the '/' shortcut asks the palette to focus its
   *  search input. Same monotonic-nonce pattern as connectionsFocusRequest. */
  paletteSearchFocusRequest: number;
  requestPaletteSearchFocus(): void;
  selectEdge(id: string | null): void;
  addNode(kind: string, position: { x: number; y: number }): string;
  /** Drop-picker create (§7 one-gesture-one-step): the node AND its
   *  pre-wired edge land as ONE undo entry — a single undo removes both.
   *  Two separate addNode+addEdge calls cost two ⌘Z (the CT-CV-3 finding). */
  addConnectedNode(kind: string, position: { x: number; y: number }, from: { source: string; sourcePort: string; targetPort: string }): string;
  /** Duplicate every node in `ids` at a +offset; selects the clones. */
  cloneNodes(ids: string[]): void;
  /** Paste clipboard entries (a WHOLE node minus the two things paste must
   *  mint itself — `id` and `position` — plus dx/dy from the group's top-left)
   *  anchored at `anchor`; selects the pasted nodes. One undo entry.
   *
   *  H37: the entry type used to enumerate `kind/name/config/inputs`, so paste
   *  could not carry a field the list did not name even when copy had it.
   *  Deriving it from `BuilderNode` means a new node field is carried by
   *  construction — and, because `Omit` keeps optional fields optional, a
   *  clipboard entry captured by an older build still satisfies it. */
  pasteNodes(entries: PasteNodeEntry[], anchor: { x: number; y: number }): void;
  /** Align / distribute the selected nodes by their top-left positions
   *  (no measured dimensions needed): left edges, top edges, or even
   *  horizontal / vertical spacing. One undo entry. */
  alignNodes(ids: string[], mode: 'left' | 'top' | 'distribute-h' | 'distribute-v'): void;
  updateNode(id: string, patch: Partial<Pick<BuilderNode, 'name' | 'position' | 'config' | 'inputs' | 'outputRole'>>): void;
  /** Commit final positions for several nodes in one undo entry — used for
   *  group drag so one gesture is one undo. */
  moveNodes(moves: { id: string; position: { x: number; y: number } }[]): void;
  removeNode(id: string): void;
  /** Remove several nodes (and their incident edges) in one undo entry. */
  removeNodes(ids: string[]): void;
  addEdge(edge: Omit<BuilderEdge, 'id'>): void;
  updateEdge(id: string, patch: Partial<Omit<BuilderEdge, 'id' | 'source' | 'target' | 'sourcePort' | 'canonicalSourceOutput' | 'targetPort'>>): void;
  removeEdge(id: string): void;
  /** ADR 0773 D5 — apply kept suggestion ops as ONE undo entry, through the
   *  ordinary persist → CAS autosave. The AI has no other write path. */
  applyEditOps(ops: readonly EditOp[]): boolean[];
  undo(): void;
  redo(): void;
  snapshot(): SavedWorkflow;
  persist(): void;
  /** ADR 0369 — set on a promoted draft: drops `transient` locally so the
   *  next autosave echoes the promoted lifecycle. */
  clearTransient(): void;

  /** Begin painting a run onto the canvas. Resets any prior overlay. */
  startOverlay(runId: string, backendIdToBuilder: Record<string, string>): void;
  /** Fold a single run event into the overlay's per-node status. */
  applyRunEvent(ev: RunEventDoc): void;
  /** Clear the overlay (run finished + user dismissed, or new edit). */
  clearOverlay(): void;

  /** ADR 0475 — replace the whole debug session (load / prefill / clear). */
  setDebugSession(session: DebugSession | null): void;
  /** ADR 0475 — upsert one pin (keyed by builder node id). */
  setDebugPin(builderNodeId: string, pin: DebugPinEntry): void;
  /** ADR 0475 — remove one pin; clears the session when it was the last. */
  removeDebugPin(builderNodeId: string): void;
  /** ADR 0476 — set/clear the heatmap values (ADR 0482: `mode` labels them;
   *  defaults to 'failures' so existing callers are unchanged). */
  setFailureHeat(heat: Record<string, number> | null, mode?: HeatMode): void;
  /** ADR 0481 — suspend/resume the backend autosave for a live room. */
  setCollabLive(live: boolean): void;
  /** ADR 0481 D5 — mirror the awareness peers for the canvas markers. */
  setCollabPeers(peers: CollabPeerMarker[] | null): void;
}

function clone(s: { nodes: BuilderNode[]; edges: BuilderEdge[] }): Snapshot {
  return {
    // `inputs` deep-copied alongside `config` — it was the only node sub-object
    // left shared across history snapshots.
    nodes: s.nodes.map((n) => ({
      ...n,
      position: { ...n.position },
      config: { ...n.config },
      ...(n.inputs ? { inputs: { ...n.inputs } } : {}),
    })),
    edges: s.edges.map((e) => ({ ...e })),
  };
}

/** The builder store's state + actions, shared by the singleton below and by
 *  the read-only run-view instances (`builder/store/readOnlyBuilderStore.ts`). */
export const builderStoreInitializer: StateCreator<BuilderState> = (set, get) => ({
  workflowId: '',
  name: i18n.t('builder:untitledWorkflow'),
  defaultInputs: '{}',
  inputSchema: '',
  nodes: [],
  edges: [],
  selectedNodeId: null,
  selectedNodeIds: [],
  selectedEdgeId: null,
  past: [],
  future: [],
  readOnly: false,
  overlay: null,
  debugSession: null,
  failureHeat: null,
  failureHeatMode: 'failures',
  collabLive: false,
  collabPeers: null,
  connectionsFocusRequest: 0,
  paletteSearchFocusRequest: 0,
  lifecycle: undefined,
  metadata: undefined,
  removedReferencedNodeIds: [],
  syncState: 'pending',
  baseRevision: undefined,

  loadFromSaved(wf) {
    // ADR 0770 D6 — a pending save for ANOTHER workflow is flushed, not dropped
    // (switching workflows inside the 1.5s debounce used to lose the edit). A
    // pending save for THIS workflow is still cancelled: that is the ADR 0474
    // restore/import reload, where it would overwrite the just-loaded head.
    if (pendingSync && pendingSync.id !== wf.id) flushPendingBackendSync();
    else cancelPendingBackendSync();
    set({
      workflowId: wf.id,
      // The caller adopts the head's revision after the load (setBaseRevision).
      baseRevision: undefined,
      syncState: 'pending',
      name: wf.name,
      lifecycle: wf.lifecycle,
      metadata: wf.metadata,
      // Grade-pass: without this the disclosure follows you to the next
      // workflow and misattributes another workflow's node ids to it.
      removedReferencedNodeIds: [],
      defaultInputs: wf.defaultInputs ?? '{}',
      inputSchema: wf.inputSchema ?? '',
      variables: wf.variables,
      configurableSchema: wf.configurableSchema,
      nodes: wf.nodes.map((n) => ({ ...n, position: { ...n.position }, config: { ...n.config } })),
      edges: wf.edges.map((e) => ({ ...e })),
      selectedNodeId: null,
      selectedNodeIds: [],
      past: [],
      future: [],
      overlay: null,
      // ADR 0475 — pins belong to a workflow; never carry them across loads
      // (BuilderShell re-loads the new workflow's server-side session).
      debugSession: null,
      failureHeat: null,
      failureHeatMode: 'failures',
      // ADR 0481 — a session is per-workflow; the shell tears it down on
      // navigation, this only clears the marker mirror across loads.
      collabPeers: null,
    });
    // ADR 0789 — remember the canvas as loaded (see `isCanvasPristine`).
    const loadedJson = wireJsonOf(get().snapshot());
    pristineCanvas = loadedJson !== undefined ? { id: wf.id, json: loadedJson } : undefined;
  },

  setName(name) {
    set({ name });
    get().persist();
  },

  setDefaultInputs(value) {
    set({ defaultInputs: value });
    get().persist();
  },

  setInputSchema(value) {
    set({ inputSchema: value });
    get().persist();
  },

  selectNode(id) {
    set({ selectedNodeId: id, selectedNodeIds: id ? [id] : [], selectedEdgeId: null });
  },

  setSelection(ids) {
    set({
      selectedNodeIds: ids,
      selectedNodeId: ids.length === 1 ? ids[0]! : null,
      ...(ids.length > 0 ? { selectedEdgeId: null } : {}),
    });
  },

  requestConnectionsFocus() {
    set({ connectionsFocusRequest: get().connectionsFocusRequest + 1 });
  },

  requestPaletteSearchFocus() {
    set({ paletteSearchFocusRequest: get().paletteSearchFocusRequest + 1 });
  },

  selectEdge(id) {
    set({ selectedEdgeId: id, selectedNodeId: null, selectedNodeIds: [] });
  },

  addNode(kind, position) {
    const entry = catalogEntry(kind);
    if (!entry) return '';
    const id = `n_${crypto.randomUUID().slice(0, 8)}`;
    const node: BuilderNode = {
      id,
      kind: entry.kind,
      name: entry.label,
      position,
      config: defaultConfigFor(kind),
    };
    pushHistory(set, get);
    set({ nodes: [...get().nodes, node], selectedNodeId: id, selectedNodeIds: [id] });
    get().persist();
    return id;
  },

  addConnectedNode(kind, position, from) {
    const entry = catalogEntry(kind);
    if (!entry) return '';
    const id = `n_${crypto.randomUUID().slice(0, 8)}`;
    const node: BuilderNode = {
      id,
      kind: entry.kind,
      name: entry.label,
      position,
      config: defaultConfigFor(kind),
    };
    // No self-loop/duplicate guard needed — the target node is brand new.
    pushHistory(set, get);
    set({
      nodes: [...get().nodes, node],
      edges: [...get().edges, { id: `e_${crypto.randomUUID().slice(0, 8)}`, source: from.source, sourcePort: from.sourcePort, canonicalSourceOutput: from.sourcePort, target: id, targetPort: from.targetPort }],
      selectedNodeId: id,
      selectedNodeIds: [id],
    });
    get().persist();
    return id;
  },

  cloneNodes(ids) {
    const set0 = new Set(ids);
    const sources = get().nodes.filter((n) => set0.has(n.id));
    if (sources.length === 0) return;
    const OFFSET = 32;
    const clones: BuilderNode[] = sources.map((s) => ({
      // H37 — carry EVERY field by CONSTRUCTION. This used to enumerate
      // `{id, kind, name, position, config, inputs}`, so a duplicate silently
      // dropped any field the list did not name: `outputRole` (RFC 0065 / ADR
      // 0440 P1) has been lost here since it was added, and every future field
      // would be too. Spread first, override only what MUST differ.
      ...s,
      id: `n_${crypto.randomUUID().slice(0, 8)}`,
      position: { x: s.position.x + OFFSET, y: s.position.y + OFFSET },
      // Re-copy the mutable containers so the clone does not alias the source.
      config: { ...s.config },
      ...(s.inputs ? { inputs: { ...s.inputs } } : {}),
    }));
    pushHistory(set, get);
    const cloneIds = clones.map((c) => c.id);
    set({
      nodes: [...get().nodes, ...clones],
      selectedNodeIds: cloneIds,
      selectedNodeId: cloneIds.length === 1 ? cloneIds[0]! : null,
    });
    get().persist();
  },

  pasteNodes(entries, anchor) {
    if (entries.length === 0) return;
    const clones: BuilderNode[] = entries.map(({ dx, dy, ...rest }) => ({
      // H37 — same construction rule as `cloneNodes` above: spread the
      // clipboard entry (which is now a whole node minus id/position) and
      // override only the id and the anchored position.
      ...rest,
      id: `n_${crypto.randomUUID().slice(0, 8)}`,
      position: { x: anchor.x + dx, y: anchor.y + dy },
      config: { ...rest.config },
      ...(rest.inputs ? { inputs: { ...rest.inputs } } : {}),
    }));
    pushHistory(set, get);
    const cloneIds = clones.map((c) => c.id);
    set({
      nodes: [...get().nodes, ...clones],
      selectedNodeIds: cloneIds,
      selectedNodeId: cloneIds.length === 1 ? cloneIds[0]! : null,
    });
    get().persist();
  },

  alignNodes(ids, mode) {
    const set0 = new Set(ids);
    const sel = get().nodes.filter((n) => set0.has(n.id));
    if (sel.length < 2) return;
    const pos = new Map<string, { x: number; y: number }>();
    if (mode === 'left') {
      const x = Math.min(...sel.map((n) => n.position.x));
      for (const n of sel) pos.set(n.id, { x, y: n.position.y });
    } else if (mode === 'top') {
      const y = Math.min(...sel.map((n) => n.position.y));
      for (const n of sel) pos.set(n.id, { x: n.position.x, y });
    } else if (mode === 'distribute-h') {
      const sorted = [...sel].sort((a, b) => a.position.x - b.position.x);
      const minX = sorted[0]!.position.x;
      const maxX = sorted[sorted.length - 1]!.position.x;
      const step = (maxX - minX) / (sorted.length - 1);
      sorted.forEach((n, i) => pos.set(n.id, { x: minX + step * i, y: n.position.y }));
    } else {
      const sorted = [...sel].sort((a, b) => a.position.y - b.position.y);
      const minY = sorted[0]!.position.y;
      const maxY = sorted[sorted.length - 1]!.position.y;
      const step = (maxY - minY) / (sorted.length - 1);
      sorted.forEach((n, i) => pos.set(n.id, { x: n.position.x, y: minY + step * i }));
    }
    pushHistory(set, get);
    set({ nodes: get().nodes.map((n) => (pos.has(n.id) ? { ...n, position: pos.get(n.id)! } : n)) });
    get().persist();
  },

  updateNode(id, patch) {
    pushHistory(set, get);
    set({
      nodes: get().nodes.map((n) =>
        n.id === id
          ? {
              ...n,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              ...(patch.position !== undefined ? { position: patch.position } : {}),
              ...(patch.config !== undefined ? { config: patch.config } : {}),
              // `in patch` (not `!== undefined`) so callers can CLEAR
              // the annotation by passing `outputRole: undefined`.
              // `name` / `position` / `config` never get cleared in
              // practice; `outputRole` does (the Inspector's "(none)"
              // option) so it needs the in-check.
              ...('outputRole' in patch ? { outputRole: patch.outputRole } : {}),
              // `in patch` for the same reason as outputRole — a caller must be
              // able to CLEAR preset inputs. Note this allowlist is a SECOND
              // gate beside the `Pick` in the interface above: widening only the
              // type let `inputs` typecheck while this body silently dropped it,
              // which is the very defect ADR 0523 exists to fix, reproduced one
              // layer in. Both must move together.
              ...('inputs' in patch ? { inputs: patch.inputs } : {}),
            }
          : n,
      ),
    });
    get().persist();
  },

  moveNodes(moves) {
    if (moves.length === 0) return;
    const byId = new Map(moves.map((m) => [m.id, m.position]));
    pushHistory(set, get);
    set({
      nodes: get().nodes.map((n) =>
        byId.has(n.id) ? { ...n, position: byId.get(n.id)! } : n,
      ),
    });
    get().persist();
  },

  removeNode(id) {
    pushHistory(set, get);
    set({
      nodes: get().nodes.filter((n) => n.id !== id),
      edges: get().edges.filter((e) => e.source !== id && e.target !== id),
      selectedNodeId: get().selectedNodeId === id ? null : get().selectedNodeId,
      selectedNodeIds: get().selectedNodeIds.filter((x) => x !== id),
    });
    get().persist();
  },

  removeNodes(ids) {
    if (ids.length === 0) return;
    const doomed = new Set(ids);
    pushHistory(set, get);
    set({
      nodes: get().nodes.filter((n) => !doomed.has(n.id)),
      edges: get().edges.filter((e) => !doomed.has(e.source) && !doomed.has(e.target)),
      selectedNodeId:
        get().selectedNodeId && doomed.has(get().selectedNodeId!) ? null : get().selectedNodeId,
      selectedNodeIds: get().selectedNodeIds.filter((x) => !doomed.has(x)),
    });
    get().persist();
  },

  addEdge(edge) {
    // New authoring controls deliberately choose a named port. Legacy loaded
    // edges are left untouched; normalize before semantic duplicate comparison.
    edge = { ...edge, canonicalSourceOutput: edge.canonicalSourceOutput === undefined ? edge.sourcePort : edge.canonicalSourceOutput };
    // Reject duplicates and self-loops.
    if (edge.source === edge.target) return;
    const exists = get().edges.some(
      (e) =>
        e.source === edge.source &&
        e.target === edge.target &&
        sameSourceBinding(e, edge) &&
        e.targetPort === edge.targetPort,
    );
    if (exists) return;
    pushHistory(set, get);
    set({
      edges: [
        ...get().edges,
        { id: `e_${crypto.randomUUID().slice(0, 8)}`, ...edge },
      ],
    });
    get().persist();
  },

  updateEdge(id, patch) {
    pushHistory(set, get);
    set({
      edges: get().edges.map((e) => (e.id === id ? { ...e, ...patch } : e)),
    });
    get().persist();
  },

  applyEditOps(ops) {
    if (ops.length === 0) return [];
    const next = applyEditOpsToGraph({ nodes: get().nodes, edges: get().edges }, ops);
    if (!next.applied.some(Boolean)) return next.applied; // nothing landed: no undo entry, no save
    pushHistory(set, get);
    set({ nodes: next.nodes, edges: next.edges });
    get().persist();
    if (get().collabLive) activeCollabFlush?.();
    return next.applied;
  },

  removeEdge(id) {
    pushHistory(set, get);
    set({
      edges: get().edges.filter((e) => e.id !== id),
      selectedEdgeId: get().selectedEdgeId === id ? null : get().selectedEdgeId,
    });
    get().persist();
  },

  undo() {
    const past = get().past;
    if (past.length === 0) return;
    const prev = past[past.length - 1]!;
    const current = clone({ nodes: get().nodes, edges: get().edges });
    set({
      nodes: prev.nodes,
      edges: prev.edges,
      past: past.slice(0, -1),
      future: [current, ...get().future].slice(0, HISTORY_MAX),
    });
    get().persist();
  },

  redo() {
    const future = get().future;
    if (future.length === 0) return;
    const next = future[0]!;
    const current = clone({ nodes: get().nodes, edges: get().edges });
    set({
      nodes: next.nodes,
      edges: next.edges,
      past: [...get().past, current].slice(-HISTORY_MAX),
      future: future.slice(1),
    });
    get().persist();
  },

  snapshot() {
    const s = get();
    return {
      id: s.workflowId,
      name: s.name,
      version: '1.0.0',
      nodes: s.nodes,
      edges: s.edges,
      defaultInputs: s.defaultInputs,
      ...(s.inputSchema.trim() ? { inputSchema: s.inputSchema } : {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      // ADR 0440 P1 (grade-pass) — snapshot() is typed SavedWorkflow but was
      // omitting both of these, so the Run path registered a definition with NO
      // metadata and the route (which replaces wholesale) ERASED it. Pressing
      // Run therefore destroyed exactly what the autosave preserves.
      ...(s.lifecycle ? { lifecycle: s.lifecycle } : {}),
      ...(s.metadata ? { metadata: s.metadata } : {}),
      ...(s.variables !== undefined ? { variables: s.variables } : {}),
      ...(s.configurableSchema !== undefined ? { configurableSchema: s.configurableSchema } : {}),
    };
  },

  clearTransient() {
    const cur = get().lifecycle;
    if (!cur?.transient) return;
    const { transient: _dropped, ...rest } = cur;
    set({ lifecycle: Object.keys(rest).length ? rest : undefined });
    get().persist();
  },

  persist() {
    const s = get();
    if (!s.workflowId) return;
    const wf = {
      id: s.workflowId,
      name: s.name,
      version: '1.0.0',
      nodes: s.nodes,
      edges: s.edges,
      defaultInputs: s.defaultInputs,
      ...(s.inputSchema.trim() ? { inputSchema: s.inputSchema } : {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(s.lifecycle ? { lifecycle: s.lifecycle } : {}),
      ...(s.metadata ? { metadata: s.metadata } : {}),
      ...(s.variables !== undefined ? { variables: s.variables } : {}),
      ...(s.configurableSchema !== undefined ? { configurableSchema: s.configurableSchema } : {}),
    };
    upsertSavedWorkflow(wf); // immediate local (offline-safe)
    scheduleBackendSync(wf); // debounced write-through to the backend (R-D)
  },

  startOverlay(runId, backendIdToBuilder) {
    set({
      overlay: { runId, backendIdToBuilder, nodeStatus: {}, nodeDetail: {}, runStatus: 'running' },
    });
  },

  applyRunEvent(ev) {
    const overlay = get().overlay;
    if (!overlay || ev.runId !== overlay.runId) return;
    // Run-level terminal transitions update the banner status.
    if (ev.type === 'run.completed') { set({ overlay: { ...overlay, runStatus: 'completed' } }); return; }
    if (ev.type === 'run.failed') { set({ overlay: { ...overlay, runStatus: 'failed' } }); return; }
    if (ev.type === 'run.cancelled') { set({ overlay: { ...overlay, runStatus: 'cancelled' } }); return; }
    // Node-level transitions paint individual nodes.
    if (!ev.nodeId) return;
    const builderId = overlay.backendIdToBuilder[ev.nodeId];
    if (!builderId) return;
    const next: NodeRunStatus | null =
      ev.type === 'node.started' ? 'running'
      : ev.type === 'node.completed' ? 'completed'
      : ev.type === 'node.failed' ? 'failed'
      : ev.type === 'node.suspended' ? 'suspended'
      : isInterruptResolvedEvent(ev.type) ? 'running'
      : null;
    if (!next) return;
    const prevDetail = overlay.nodeDetail[builderId];
    set({
      overlay: {
        ...overlay,
        nodeStatus: { ...overlay.nodeStatus, [builderId]: next },
        // CV-17 — drawer detail: latest transition time; the payload sticks
        // from the last TERMINAL event (completed output / failed error).
        nodeDetail: {
          ...overlay.nodeDetail,
          [builderId]: {
            status: next,
            at: ev.timestamp,
            ...(ev.type === 'node.completed' || ev.type === 'node.failed'
              ? { payload: ev.payload }
              : prevDetail?.payload !== undefined ? { payload: prevDetail.payload } : {}),
          },
        },
      },
    });
  },

  clearOverlay() {
    set({ overlay: null });
  },

  setDebugSession(session) {
    set({ debugSession: session });
  },

  setDebugPin(builderNodeId, pin) {
    const s = get().debugSession;
    set({ debugSession: { ...(s ?? { pins: {} }), pins: { ...(s?.pins ?? {}), [builderNodeId]: pin } } });
  },

  removeDebugPin(builderNodeId) {
    const s = get().debugSession;
    if (!s) return;
    const pins = { ...s.pins };
    delete pins[builderNodeId];
    set({ debugSession: Object.keys(pins).length > 0 || s.sourceRunId ? { ...s, pins } : null });
  },

  setFailureHeat(heat, mode) {
    set({ failureHeat: heat, failureHeatMode: heat === null ? 'failures' : (mode ?? 'failures') });
  },

  setCollabLive(live) {
    // ADR 0770 D5 — while a room lived, ITS derive moved the head, so the base
    // this canvas holds is stale by construction. Drop it when the room ends so
    // the ADR 0481 catch-up sync is not refused as a conflict; its 201 re-arms it.
    set(live ? { collabLive: true } : { collabLive: false, baseRevision: undefined });
  },

  setBaseRevision(revision) {
    set({ baseRevision: revision });
  },

  setCollabPeers(peers) {
    set({ collabPeers: peers });
  },
});

export const useBuilderStore = create<BuilderState>(builderStoreInitializer);


function pushHistory(
  set: (partial: Partial<BuilderState>) => void,
  get: () => BuilderState,
): void {
  const current = clone({ nodes: get().nodes, edges: get().edges });
  set({ past: [...get().past, current].slice(-HISTORY_MAX), future: [] });
}
