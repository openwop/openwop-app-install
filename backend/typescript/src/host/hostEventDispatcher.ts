/**
 * Host-event dispatcher (ADR 0208 §1) — the ONE seam for record-change events
 * that have no run. Two fanouts per emit:
 *
 *   1. Outbound webhooks — the SAME subscription matching + signed durable
 *      delivery as run events (`routes/webhooks.ts`), with the tenant supplied
 *      by the EMITTER (a service mutation knows its tenant; there is no run to
 *      derive it from). Event types are host-extension-namespaced per RFC 0086
 *      §E (`host.crm.contact.created`, …) — never canonical RunEventTypes.
 *
 *   2. Workflow triggers — implements the `core.trigger.event` contract the
 *      trigger pack has always declared ("the host's event bus dispatches to
 *      the workflow when a matching event name fires") but no host layer ever
 *      built: exact-match (tenantId, eventType) against the durable host-event
 *      binding registry, then start each bound workflow through the shared
 *      `startWorkflowRun` recipe with `metadata.triggerData` set — the field
 *      `core.trigger.event` forwards as `ctx.triggerData`. Autonomous-run
 *      budgets apply exactly as schedule fires do.
 *
 * Deliberately NOT the run event log: `EventRecord.runId` is required and
 * webhook tenant scoping is run-derived (`routes/webhooks.ts:246`) — a
 * sentinel runId would corrupt per-run sequences and collapse scoping to
 * 'default'. And deliberately NOT an extension of the RFC 0099
 * `/v1/trigger-subscriptions` source enum — that is wire-governed and would
 * need an RFC; the binding registry below is host-ext only.
 */

import { randomUUID } from 'node:crypto';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { ERASED } from './subjectErasureRedaction.js';
import { rewriteRowsWithCas } from './subjectActorReattribution.js';
import { hostEventTypeSpellings, v2HostEventType } from './hostEventNames.js';
import { hostEventEntryForEmitted, hostEventsV2Enabled } from './hostEventTypes.js';
import { tenantMayUseFeature } from './tenantFeatureGate.js';
import { isSellableBundleFeature } from './featureBundles.js';
import { WorkflowFeatureRefusedError } from './workflowFeatureGate.js';
import { onWorkflowForked } from './workflowsRegistry.js';
import { casRepoint } from './forkRepoint.js';
import { checkAutonomousRunBudget } from './runBudgetService.js';
import type { StartRunDeps } from './runStarter.js';
import { resolveTenantWorkflow } from './resolveLaunchDefinition.js';

const log = createLogger('host.events');

/**
 * ADR 0617 D1a — where an emit ORIGINATED when it came from inside a workflow
 * run (a feature surface called by a node). The binding loop below skips any
 * binding whose `workflowId` equals `origin.workflowId`: without it, a run of
 * chain X whose node emits an event X is bound to would start a SECOND run of
 * X, and that run's ungated entry nodes would fire again (the review's
 * BLOCKER-2). Stamped only by the emitting surface; never a webhook field.
 */
export interface HostEventOrigin {
  runId?: string;
  workflowId?: string;
  /** ADR 0617 D1a (review BLOCKER-1 correction) — the CHAIN the emitting run's
   *  definition was expanded from (`definition.metadata.expandedFrom.chainId`).
   *  A from-chain instance is minted PER PARAMETER SET (`workflowId =
   *  chainId:expansionId`, RFC 0013 Path A), so a tenant with two instances of
   *  the same chain (one per departing employee) and a binding on either would
   *  still be re-triggered by the instance-id compare alone: a run of B emits,
   *  B ≠ A, A starts, A's ungated entry nodes fire for the WRONG employee. The
   *  loop therefore also skips a binding whose workflow shares this lineage. */
  chainId?: string;
}

export interface HostEvent {
  /** Host-extension event type, e.g. `host.crm.deal.stage-changed` (RFC 0086 §E). */
  type: string;
  tenantId: string;
  /** Ids-only by convention — never PII bodies (receivers re-fetch under authz). */
  payload: Record<string, unknown>;
  /** ADR 0617 D1a — the emitting run, when the emit came from a workflow surface. */
  origin?: HostEventOrigin;
}

/** A delivered host event (the webhook POST body). `origin` is NOT delivered —
 *  it is dispatcher routing state (ADR 0617 D1a), not part of the wire body. */
export interface HostEventEnvelope extends Omit<HostEvent, 'origin'> {
  eventId: string;
  timestamp: string;
}

/** Durable event→workflow binding (ADR 0208 §1). */
export interface HostEventBinding {
  bindingId: string;
  tenantId: string;
  eventType: string;
  workflowId: string;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// Tenant secondary index armed (audit CRMGAP-3): emitHostEvent runs on EVERY
// CRM/CSM/email mutation — the binding lookup must be a bounded per-tenant
// slice, never a full cross-tenant scan.
const bindings = new DurableCollection<HostEventBinding>('hostevent:binding', (b) => b.bindingId, undefined, (b) => b.tenantId);
declareCollection('hostevent:binding', { // ADR 1169 P2
  owner: 'host', description: 'One binding from a host event type to the workflow it starts, with who created it', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseOperatorAttributionSubject', retention: { kind: 'permanent', reason: 'tenant configuration, kept until the binding is deleted' }, references: [{ field: 'workflowId', target: 'wfreg', onDelete: 'keep' }],
});

export const MAX_BINDINGS_PER_TENANT = 200;

export async function listHostEventBindings(tenantId: string): Promise<HostEventBinding[]> {
  return bindings.listForTenantIndexed(tenantId);
}

/**
 * ADR 1169/1170 CAT-10 — DSAR erasure: the binding is tenant automation and is
 * KEPT; a `createdBy` naming the subject becomes `[erased]`. That value is also
 * the fire's `orgScopeSubject` (ADR 0832 D3), and `[erased]` holds no org
 * membership, so the binding keeps firing with the narrowest org scope — fail
 * closed, the same as a binding whose creator left the workspace.
 */
export async function eraseHostEventBindingSubject(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  // Compare-and-swap: an edit or delete of the binding between the read and the write wins.
  return rewriteRowsWithCas(bindings, (b) => b.bindingId, (await listHostEventBindings(tenantId)).filter((b) => b.tenantId === tenantId && forms.has(b.createdBy)),
    (cur) => (cur.tenantId === tenantId && forms.has(cur.createdBy) ? { ...cur, createdBy: ERASED } : null), 'host-event binding erasure');
}

/** ADR 1170 — the read twin of `eraseHostEventBindingSubject`. Read only. */
export async function listHostEventBindingsForSubjectExport(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await listHostEventBindings(tenantId))
    .filter((b) => b.tenantId === tenantId && forms.has(b.createdBy))
    .map((b) => ({ ...b }));
}

export async function createHostEventBinding(input: {
  tenantId: string;
  eventType: string;
  workflowId: string;
  createdBy: string;
}): Promise<HostEventBinding> {
  const ts = new Date().toISOString();
  const b: HostEventBinding = {
    bindingId: `hevb:${randomUUID()}`,
    tenantId: input.tenantId,
    eventType: input.eventType,
    workflowId: input.workflowId,
    enabled: true,
    createdBy: input.createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
  await bindings.put(b);
  return b;
}

export async function deleteHostEventBinding(tenantId: string, bindingId: string): Promise<boolean> {
  const b = await bindings.get(bindingId);
  if (!b || b.tenantId !== tenantId) return false;
  await bindings.delete(bindingId);
  return true;
}

/** Flip a binding's `enabled` flag (the admin-UI toggle). Tenant-guarded like
 *  delete: a cross-tenant bindingId resolves `null` (never leaks existence). */
export async function updateHostEventBindingEnabled(
  tenantId: string,
  bindingId: string,
  enabled: boolean,
): Promise<HostEventBinding | null> {
  const b = await bindings.get(bindingId);
  if (!b || b.tenantId !== tenantId) return null;
  const updated: HostEventBinding = { ...b, enabled, updatedAt: new Date().toISOString() };
  await bindings.put(updated);
  return updated;
}

interface DispatcherDeps extends StartRunDeps {
  /** The webhook fanout seam exported by routes/webhooks.ts (injected at boot
   *  so host/ does not import routes/ — layering stays routes → host). */
  deliverWebhooks: (event: HostEventEnvelope) => Promise<void>;
  /** Shared run starter (`host/runStarter.startWorkflowRun`), injected for the
   *  same reason + test seams. */
  startRun: (
    deps: StartRunDeps,
    input: { tenantId: string; workflowId: string; metadata?: Record<string, unknown> },
  ) => Promise<string | null>;
}

let deps: DispatcherDeps | null = null;

export function initHostEventDispatcher(d: DispatcherDeps): void {
  deps = d;
}

/** Test-only seam. */
export function __resetHostEventDispatcher(): void {
  deps = null;
}

/**
 * Person-PII markers stripped from EVERY host-event payload before any fanout
 * (CRMGAP-16 — ADR 0208 §1 correction, 2026-07-03): the "ids-only" payload
 * discipline was convention-only, and the seam's first external consumer
 * (`campaign-brief/briefService.ts`) already shipped a content field
 * (`name`). Rather than "ids only" (unenforceable — an id-shaped string
 * carries no signal distinguishing an artifact id from a person id), the
 * ENFORCEABLE rule this strips to is "no person-PII fields": exact `email`/
 * `phone` keys, plus any key ENDING `Email`/`Phone` (e.g. `contactEmail`) —
 * unambiguous person-PII markers. A non-person artifact's `name` (a campaign
 * brief title, a template name, an entity label, …) is explicitly ALLOWED —
 * brief/template names are not PII-declared (see `declarePiiFields` call
 * sites) and are the established precedent this rule codifies, not breaks.
 */
const PII_PAYLOAD_KEY = /^email$|^phone$|Email$|Phone$/;

/** Strip PII-marker keys from a payload; log once (with the stripped key
 *  names, never their values) when anything was removed. */
function stripPiiPayload(payload: Record<string, unknown>, type: string): Record<string, unknown> {
  const stripped: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (PII_PAYLOAD_KEY.test(key)) {
      stripped.push(key);
      continue;
    }
    out[key] = value;
  }
  if (stripped.length > 0) {
    log.warn('host_event_payload_pii_stripped', { type, keys: stripped });
  }
  return out;
}

/** The chain a definition was expanded from (`expandedFrom.chainId`, with the
 *  loader's sibling `metadata.chainId` as the fallback stamp), or undefined for
 *  an authored workflow. */
export function chainIdOfDefinition(definition: { metadata?: unknown } | null | undefined): string | undefined {
  const meta = definition?.metadata as { expandedFrom?: { chainId?: unknown }; chainId?: unknown } | undefined;
  const fromExpansion = meta?.expandedFrom?.chainId;
  if (typeof fromExpansion === 'string' && fromExpansion.length > 0) return fromExpansion;
  return typeof meta?.chainId === 'string' && meta.chainId.length > 0 ? meta.chainId : undefined;
}

/**
 * The client (org) an event-triggered workflow is bound to, decided by the workflow's
 * OWNING feature (host code never imports a feature). A resolver returns:
 *  - `undefined` — not my workflow, ask the next resolver;
 *  - `null` — mine, and not org-bound (e.g. a journey in a workspace with no clients);
 *  - an org id — mine, and it may only start for an event about that org.
 *
 * Found by fl2-86 (feature-loop row 73 area): a journey chain is instantiated per client,
 * but its binding carried no org, so client A's post-webinar journey started on client B's
 * `host.webinar.attended` and mailed B's attendee under A's brand.
 */
export type EventTriggerOrgResolver = (tenantId: string, definition: { metadata?: unknown }) => Promise<string | null | undefined>;
const eventTriggerOrgResolvers: EventTriggerOrgResolver[] = [];

/** A feature registers how to read its event-triggered workflows' client (idempotent by reference). */
export function registerEventTriggerOrgResolver(fn: EventTriggerOrgResolver): void {
  if (!eventTriggerOrgResolvers.includes(fn)) eventTriggerOrgResolvers.push(fn);
}

/**
 * The host events whose payload ALWAYS names the org (`payload.orgId`), read from their
 * emitters: a form submission (`forms/emit.ts`), the webinar phases
 * (`webinarProcessor.ts`), every deal transition (`crm/entities/deals.ts`, the org-scoped
 * entity) and a contact conversion (`convertService.ts`). Contact events otherwise never
 * do: contacts are tenant-scoped (`contactsService.ts`, "no orgId"). Only these can start
 * an org-bound workflow, so the binding route refuses any other event for one.
 */
export const ORG_CARRYING_EVENT_TYPES: readonly string[] = [
  'host.forms.submission.created',
  'host.webinar.registered', 'host.webinar.attended', 'host.webinar.no-show',
  'host.crm.deal.created', 'host.crm.deal.updated', 'host.crm.deal.deleted', 'host.crm.deal.stage-changed', 'host.crm.deal.won', 'host.crm.deal.lost',
  'host.crm.contact.converted',
  // ADR 1366 D7 — every CMS page and release event names its org (`recordCmsAction`, `releaseService.record`).
  'host.cms.page.submitted', 'host.cms.page.published', 'host.cms.page.rejected', 'host.cms.page.archived', 'host.cms.page.unpublished', 'host.cms.page.restored',
  'host.cms.release.submitted', 'host.cms.release.published',
];
const ORG_CARRYING_SPELLINGS: ReadonlySet<string> = new Set(ORG_CARRYING_EVENT_TYPES.flatMap((t) => [...hostEventTypeSpellings(t)]));
export function eventTypeCarriesOrg(eventType: string): boolean {
  return [...hostEventTypeSpellings(eventType)].some((t) => ORG_CARRYING_SPELLINGS.has(t));
}

/** The org a workflow definition is bound to for event triggers, or null (not org-bound).
 *  Throws when a resolver does (an org that is no longer a client). */
export async function eventTriggerOrgOf(tenantId: string, definition: { metadata?: unknown }): Promise<string | null> {
  for (const r of eventTriggerOrgResolvers) {
    const bound = await r(tenantId, definition);
    if (bound !== undefined) return bound || null;
  }
  return null;
}

/** May this binding start for this event? An org-bound workflow starts only for an event
 *  whose `payload.orgId` is its org; an event naming no org never starts one. A resolver
 *  that throws (the bound org is no longer a client, a store error) refuses: this guard
 *  only ever narrows what a binding can start. */
async function eventMatchesBoundOrg(tenantId: string, workflowId: string, payload: unknown): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!deps || eventTriggerOrgResolvers.length === 0) return { ok: true };
  let bound: string | null | undefined;
  try {
    const wf = await resolveTenantWorkflow(deps.hostSuite.workflowCatalog, tenantId, workflowId);
    if (!wf?.definition) return { ok: true }; // startRun resolves (and refuses) the same id itself
    for (const r of eventTriggerOrgResolvers) {
      bound = await r(tenantId, wf.definition);
      if (bound !== undefined) break;
    }
  } catch (err) {
    return { ok: false, reason: `org_scope_unresolved:${err instanceof Error ? err.message : String(err)}` };
  }
  if (!bound) return { ok: true };
  const eventOrg = payload && typeof payload === 'object' ? (payload as { orgId?: unknown }).orgId : undefined;
  if (typeof eventOrg !== 'string' || eventOrg === '') return { ok: false, reason: 'event_has_no_org' };
  return eventOrg === bound ? { ok: true } : { ok: false, reason: 'other_org' };
}

/** Does the BOUND workflow descend from `chainId`? A catalog miss or an
 *  unreadable definition answers `false` — the binding then proceeds to
 *  `startRun`, which resolves (and refuses) the same id on its own path; this
 *  guard never widens what a binding can start, it only narrows it. */
async function boundWorkflowSharesChain(tenantId: string, workflowId: string, chainId: string): Promise<boolean> {
  if (!deps) return false;
  try {
    const wf = await resolveTenantWorkflow(deps.hostSuite.workflowCatalog, tenantId, workflowId); // ADR 0823
    return chainIdOfDefinition(wf?.definition) === chainId;
  } catch (err) {
    log.warn('host_event_lineage_resolve_failed', { workflowId, chainId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/**
 * ADR 0820 §7 / G10 — the feature that owns a host event: the `<feature>`
 * segment of `host.<feature>.<entity>.<verb>` (read through the ADR 0792 v2
 * projection, so `crm.segment.entered` and the `openwop-app.` spellings resolve
 * too). `null` for a name this host does not own. A segment with no registered
 * toggle (`kanban`, `users`, …) is core and resolves as always-on downstream.
 */
export function hostEventOwningFeature(type: string): string | null {
  const v2 = v2HostEventType(type);
  if (!v2) return null;
  const seg = v2.split('.')[1];
  return seg && seg.length > 0 ? seg : null;
}

/**
 * Emit one host event. Fire-and-forget by contract: NEVER throws — a webhook
 * or trigger failure must not fail the mutation that emitted it. Callers may
 * `void emitHostEvent(...)` safely.
 */
export async function emitHostEvent(event: HostEvent): Promise<void> {
  try {
    if (!deps) return; // pre-boot / minimal test app — nothing to fan out to.
    // CRMGAP-16: strip ONCE, before either fanout, so webhooks AND
    // `metadata.triggerData` (below) both only ever see the safe payload.
    const safePayload = stripPiiPayload(event.payload, event.type);
    const { origin, ...wireEvent } = event;
    const envelope: HostEventEnvelope = {
      ...wireEvent,
      payload: safePayload,
      // ADR 0825 P1 — under the RFC 0236 flag the id is minted in the v2
      // `eventId` grammar (no `:`), so the webhook body, the `/host/events`
      // frame and `run.metadata.hostEvent.eventId` carry ONE id. Flag off: unchanged.
      eventId: hostEventsV2Enabled() ? `hev-${randomUUID()}` : `hev:${randomUUID()}`,
      timestamp: new Date().toISOString(),
    };
    // ADR 0820 §7 / G10 — started BEFORE the webhook fanout so the binding loop
    // below pays no added latency after delivery (see the gate below). Never throws.
    const eventFeature = hostEventOwningFeature(event.type);
    const featureUsable: Promise<boolean> = eventFeature && isSellableBundleFeature(eventFeature)
      ? tenantMayUseFeature(eventFeature, event.tenantId)
      : Promise.resolve(true);
    await deps.deliverWebhooks(envelope).catch((err) => {
      log.warn('host_event_webhook_fanout_failed', { type: event.type, error: err instanceof Error ? err.message : String(err) });
    });
    // ADR 0792 — a binding may name the event in either spelling (the in-process
    // v1 name, or its v2 `openwop-app.` projection); stored rows are never rewritten.
    // ADR 0825 / RFC 0236 — and in its two-segment `hostEvents` type
    // (`openwop-app.crm-contact-created`). The binding route has always ACCEPTED
    // that spelling (`isV2HostEventName` allows two segments after the org), so
    // without it here such a binding was stored and then never fired.
    const spellings = new Set(hostEventTypeSpellings(event.type));
    const advertised = hostEventEntryForEmitted(event.type)?.type;
    if (advertised !== undefined) spellings.add(advertised);
    const matched = (await bindings.listForTenantIndexed(event.tenantId)).filter(
      (b) => b.enabled && spellings.has(b.eventType),
    );
    // ADR 0820 §7 / G10 — a binding starts workflows off a FEATURE's event, so
    // the event's owning feature must be usable by this tenant (toggle + plan).
    // A silent, cheap skip: the webhook fanout above is the normative wire and
    // stays ungated.
    //
    // Only for a SELLABLE bundle feature: a non-sellable toggle (`orgs`,
    // `forms`, …) is not a paywall, and several of their emitters do not gate
    // on their own toggle, so refusing their bindings would break automation
    // the feature itself still performs.
    if (matched.length > 0 && !(await featureUsable)) {
      log.debug('host_event_bindings_skipped_feature', { type: event.type, tenantId: event.tenantId, featureId: eventFeature });
      return;
    }
    for (const binding of matched) {
      // ADR 0617 D1a — self-trigger guard. An event emitted from INSIDE a run of
      // the bound workflow must not start another run of that same workflow.
      if (origin?.workflowId !== undefined && origin.workflowId === binding.workflowId) {
        log.info('host_event_self_trigger_skipped', {
          type: event.type,
          tenantId: event.tenantId,
          workflowId: binding.workflowId,
          bindingId: binding.bindingId,
          ...(origin.runId ? { runId: origin.runId } : {}),
        });
        continue;
      }
      // ADR 0617 D1a, review BLOCKER-1 — chain LINEAGE guard. The instance-id
      // compare above cannot see two from-chain instances of the SAME chain
      // (each parameter set mints its own `chainId:expansionId`), so a run of
      // instance B would start instance A and fire A's ungated entry nodes with
      // A's frozen params. Resolved ONLY when the emit carries a chain origin
      // (the admin/SCIM lanes pay no read); the bound definition's stamp is the
      // honest source (`expandedFrom.chainId`), not the id's spelling — a
      // builder copy keeps the stamp and drops the `chainId:` prefix.
      if (origin?.chainId !== undefined && await boundWorkflowSharesChain(binding.tenantId, binding.workflowId, origin.chainId)) {
        log.info('host_event_chain_lineage_skipped', {
          type: event.type,
          tenantId: event.tenantId,
          workflowId: binding.workflowId,
          bindingId: binding.bindingId,
          chainId: origin.chainId,
          ...(origin.runId ? { runId: origin.runId } : {}),
        });
        continue;
      }
      // fl2-86 — an org-bound workflow starts only for an event about its own org.
      const scope = await eventMatchesBoundOrg(binding.tenantId, binding.workflowId, safePayload);
      if (!scope.ok) {
        log.info('host_event_org_scope_skipped', { type: event.type, tenantId: event.tenantId, workflowId: binding.workflowId, bindingId: binding.bindingId, reason: scope.reason });
        continue;
      }
      const budget = await checkAutonomousRunBudget(deps.storage, event.tenantId, Date.now());
      if (!budget.allowed) {
        log.warn('host_event_trigger_dropped_over_budget', { type: event.type, tenantId: event.tenantId, workflowId: binding.workflowId });
        continue;
      }
      // ADR 0482 grade-fix H1 — a PER-BINDING catch: ADR 0482 §5 changed
      // startWorkflowRun's budget-exhausted signal from a null return to a
      // typed 429 THROW. In this shared fan-out loop that throw would abort
      // the whole batch, so ONE hard-capped workflow silently suppressed
      // every OTHER workflow bound to the same event. Isolate each binding —
      // a budget refusal (or any dispatch error) drops just that one.
      try {
        const runId = await deps.startRun(deps, {
          tenantId: event.tenantId,
          workflowId: binding.workflowId,
          metadata: {
            triggerData: { eventName: event.type, payload: safePayload },
            hostEvent: { eventId: envelope.eventId, bindingId: binding.bindingId },
          },
          // ADR 0832 D3 (review B2) — whoever armed the trigger chose the workflow
          // and its params, so their org memberships bound what the fire may reach.
          // It narrows only; the fire still acts for nobody. `createdBy` is the
          // creating request's principal id, which equals the member key on the
          // cookie lane; a bearer-created binding fails closed (ADR 0832 residue).
          ...(binding.createdBy && binding.createdBy !== 'anonymous' ? { orgScopeSubject: binding.createdBy } : {}),
        });
        if (runId) log.info('host_event_triggered_run', { type: event.type, workflowId: binding.workflowId, runId });
      } catch (err) {
        // ADR 0820 §7 / G6 — the bound WORKFLOW's owning feature refused at the
        // funnel: the expected steady state for a lapsed tenant, not an error.
        if (err instanceof WorkflowFeatureRefusedError) {
          log.debug('host_event_binding_feature_refused', { type: event.type, workflowId: binding.workflowId, featureId: err.featureId, blockedBy: err.blockedBy });
          continue;
        }
        const reason = err instanceof OpenwopError ? ((err.details as { reason?: string } | undefined)?.reason ?? err.code) : (err instanceof Error ? err.message : String(err));
        log.warn('host_event_binding_dispatch_failed', { type: event.type, workflowId: binding.workflowId, bindingId: binding.bindingId, reason });
      }
    }
  } catch (err) {
    log.warn('host_event_emit_failed', { type: event.type, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Test-only: clear bindings. */
export async function __clearHostEventBindings(): Promise<void> {
  await bindings.__clear();
}

// ADR 0789 — an event source this tenant bound to a SHARED workflow starts the
// tenant's fork of it once the tenant has edited it.
onWorkflowForked('host-event:binding', async (tenantId, from, to) => {
  let n = 0;
  for (const row of await listHostEventBindings(tenantId)) {
    if (row.workflowId !== from) continue;
    if (await casRepoint(bindings, row.bindingId, (r) => (r.workflowId === from && r.tenantId === tenantId ? { ...r, workflowId: to } : null))) n += 1;
  }
  return n;
});
