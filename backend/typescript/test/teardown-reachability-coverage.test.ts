/**
 * PROPC-ERASURE-RATCHET-BLINDSPOT — the tenant-teardown REACHABILITY coverage gate.
 *
 * A structural cure for the class PROPC-ERASURE-TEARDOWN exposed (fixed in #3524):
 * a feature `DurableCollection` whose rows are NOT reachable by the generic tenant
 * teardown (`purgeTenantHostExt` → `purgeTenantRows`) survives account deletion.
 * `purgeTenantRows` matches a row to a tenant via `this.tenantOf(row)` when a
 * `tenantOf` resolver was supplied, else it falls back to `jsonTenantId(parsed)`,
 * which probes ONLY a TOP-LEVEL `tenantId` field. `proposals` keyed
 * `${owner.tenant}::${id}` with the tenant NESTED at `owner.tenant` and NO
 * `tenantOf` → `jsonTenantId` returned undefined → every row SKIPPED → subject PII
 * survived teardown.
 *
 * The subject-erasure COVERAGE ratchet (`subject-erasure-coverage.test.ts`) only
 * enumerates `src/host/**` namespaces and TRUSTS a manual audit for
 * `src/features/**` — so this teardown-reachability class was structurally
 * INVISIBLE for every feature store. This gate closes that blindspot: it
 * enumerates EVERY `new DurableCollection` namespace under `src/features/**`
 * (a fixed, source-derived denominator — immune to the lazy-construction
 * false-green a pure-runtime registry enumeration would suffer for a PII gate)
 * and requires each to be tenant-teardown-reachable by exactly ONE of three
 * signals, or classified with a cited reason:
 *
 *   1. a `tenantOf` resolver (the 4th constructor arg), OR
 *   2. the key-fn references a top-level `<param>.tenantId` (⇒ the row carries a
 *      top-level `tenantId` field `jsonTenantId` finds), OR
 *   3. (hand-classified) the row carries a top-level `tenantId` field the key
 *      doesn't reference / a registered `registerTenantPurgeHook` (ADR 0590)
 *      sweeps it / it is host-global with no tenant dimension (EXEMPT) / it is a
 *      known un-reachable orphan gap (RECORDED_DEBT, shrink-only).
 *
 * A NEW feature store that is neither auto-reachable nor classified FAILS this
 * test the day it is written — the born-red the blindspot never had. The
 * `proposals` construction BEFORE #3524 (no `tenantOf`, nested `owner.tenant`)
 * would have been auto-pass=false AND unclassified ⇒ red.
 *
 * NOTE THE PROBE THAT BUILT THE MAP WAS FALLIBLE (it mis-read `tenantId` on
 * flat-bodied types 3× during authoring). The gate therefore does NOT ship
 * fragile static type-analysis: signals 1–2 are robust constructor-shape facts,
 * and signal 3 is a hand-audited, per-entry-cited map (the
 * `subject-erasure-coverage` precedent). The runtime witness below proves the
 * MECHANISM the map's REACHABLE_* verdicts rest on, and the detection
 * self-sabotage proves signals 1–2 are not vacuous.
 *
 * COVERAGE BOUNDARY (stated, not silently omitted): this gate enumerates DIRECT
 * `new DurableCollection('<literal-ns>', …)` constructions under `src/features/**`.
 * It does NOT reach collections created by a PARAMETRIC FACTORY whose
 * `new DurableCollection` lives in `src/host` with a computed namespace —
 * `durableQueue` (`queue:${name}`) and `obligationLedger` (`config.ns`/`runsNs`),
 * which features instantiate (commerce/affiliate, kicktodo-commerce, the
 * operations DLQ). This is the SAME boundary `subject-erasure-coverage.test.ts`
 * draws; obligation-ledger teardown/retention is reasoned separately in ADR 0464
 * §4 (money-truth), and the durable DLQ has its own subject snapshot/replay seam
 * (`operations/routes.ts` → `snapshotDurableDlqSubjects`). A new feature that
 * needs teardown coverage for a factory-created collection must extend one of
 * those seams, not this gate.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import {
  DurableCollection,
  initHostExtPersistence,
  purgeTenantHostExt,
} from '../src/host/hostExtPersistence.js';
import { stripComments } from './helpers/stripComments.js';
import { featureSourceRoots } from './helpers/featureSourceRoots.js';
import { collectFeatureRatchetDeclarations } from './helpers/featureRatchetDeclarations.js';

type Bucket =
  | 'REACHABLE_ROW_TENANTID'
  | 'REACHABLE_PURGE_HOOK'
  | 'EXEMPT'
  | 'RECORDED_DEBT';

// ── The static parser: every `new DurableCollection<T>('ns', keyFn, …)` under
//    src/features. Paren-balanced + comment-stripped so a construction that
//    spans lines is read whole and a `new DurableCollection` inside a docblock
//    (the marketplace/erasure.ts grep-example) is not counted. ────────────────

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (/\.ts$/.test(p) && !/\.test\.ts$/.test(p)) out.push(p);
  }
  return out;
}

/** Strip `//…` line comments and `/*…*​/` block comments (string-literal-naive,
 *  which is fine here — we only need to not match `new DurableCollection` inside
 *  a docblock). */

/** Extract the paren-balanced argument list beginning at `openIdx` (the `(`). */
function extractArgs(src: string, openIdx: number): string[] {
  let depth = 0;
  let inStr: string | null = null;
  let tpl = 0;
  const args: string[] = [];
  let cur = '';
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    const prev = src[i - 1];
    if (inStr) {
      cur += c;
      if (c === inStr && prev !== '\\') inStr = null;
      continue;
    }
    if (c === '`') {
      tpl ^= 1;
      cur += c;
      continue;
    }
    if (tpl) {
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      cur += c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      if (depth === 1 && c === '(') continue;
      cur += c;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) {
        args.push(cur.trim());
        return args;
      }
      cur += c;
      continue;
    }
    if (c === ',' && depth === 1) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  return args;
}

interface Site {
  ns: string;
  keyFn: string;
  hasTenantOf: boolean;
  file: string;
  line: number;
}

/** Signal 1: a `tenantOf` resolver is the 4th constructor argument, present and
 *  not the literal `undefined`. ONE helper, read by parseSites AND by the
 *  self-sabotage case below, so the case tests the check the gate uses. */
function hasTenantOfArg(args: readonly string[]): boolean {
  return args.length >= 4 && args[3] !== '' && args[3] !== 'undefined';
}

/** Every `new DurableCollection<…>(…)` construction in ONE (comment-stripped)
 *  source text. Read by parseSites AND by the self-sabotage case below, so the
 *  case tests the scan the gate runs, not a copy of it. The type argument may
 *  nest one level (`<Record<string, X>>`): a flat `<[^>]*>` stops at the inner
 *  `>`, the construction never matches, and the store is silently invisible. */
function parseSource(src: string, file: string): Site[] {
  const sites: Site[] = [];
  const re = /new\s+DurableCollection\s*(?:<(?:[^<>]|<[^<>]*>)*>)?\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const openIdx = m.index + m[0].length - 1;
    const args = extractArgs(src, openIdx);
    const ns = (args[0] ?? '').replace(/^['"`]|['"`]$/g, '');
    // A DurableCollection namespace is a lowercase-initial token; anything else
    // (e.g. a stray regex-in-a-comment the strip missed) is not a real store.
    if (!/^[a-z][A-Za-z0-9:_-]*$/.test(ns)) continue;
    const line = src.slice(0, m.index).split('\n').length;
    const hasTenantOf = hasTenantOfArg(args);
    sites.push({ ns, keyFn: args[1] ?? '', hasTenantOf, file, line });
  }
  return sites;
}

function parseSites(): Site[] {
  // ADR 1031 — an adopter's feature packages (`src/adopter/features/`) too.
  return featureSourceRoots()
    .flatMap((root) => walk(root))
    .flatMap((file) => parseSource(stripComments(readFileSync(file, 'utf8')), file));
}

/** The key-fn references a TOP-LEVEL `<param>.tenantId` (⇒ the row carries a
 *  top-level `tenantId` field `jsonTenantId` will find). */
function keyRefsTopLevelTenantId(keyFn: string): boolean {
  const pm = keyFn.match(/^\(?\s*(\w+)\s*\)?\s*=>/);
  if (!pm) return false;
  return new RegExp('\\b' + pm[1] + '\\.tenantId\\b').test(keyFn);
}

function isAutoReachable(site: Site): boolean {
  return site.hasTenantOf || keyRefsTopLevelTenantId(site.keyFn);
}

// One row per namespace; a namespace with ANY tenantOf'd handle is reachable.
function distinctNamespaces(sites: Site[]): Map<string, Site> {
  const byNs = new Map<string, Site>();
  for (const s of sites) {
    const prev = byNs.get(s.ns);
    if (!prev || (isAutoReachable(s) && !isAutoReachable(prev))) byNs.set(s.ns, s);
  }
  return byNs;
}

// ── The hand-audited classification for every namespace NOT auto-reachable.
//    Each entry cites its evidence. Generated from a per-type read (the probe
//    that assisted was fallible — every REACHABLE_ROW_TENANTID was confirmed by
//    reading the row type). Fixing a RECORDED_DEBT store (adding a `tenantOf`)
//    makes it auto-reachable ⇒ REMOVE its entry here (the no-dead-entries test
//    enforces that). ──────────────────────────────────────────────────────────

const HOST_RESIDUAL_CLASSIFICATION: Record<string, { bucket: Bucket; reason: string }> = {
  'analytics:identity-link': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type IdentityLink carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'analytics:replay-meta': { bucket: 'EXEMPT', reason: 'ADR 0951 P2 review #2: host-global one-time migration sentinel ({id, at}); no tenant dimension, no subject data' },
  'analytics:replay-toggle-writes': { bucket: 'EXEMPT', reason: 'ADR 0951 P2 review #1: pending replay toggle-write markers ({writeId, scope, rows, at}), keyed by tenant or the global scope; the copied toggle rows carry beta-cohort principals and the saver (declared PII, erased by eraseReplayToggleWriteSubject, CHAN-F19 #12); every marker is deleted by the replay sweep once applied and past the settle window (≈1 h), so none outlives a tenant teardown by more than that' },
  'analytics:visitor-salt': { bucket: 'EXEMPT', reason: 'host-global per-UTC-day visitor-hashing salt (DailySalt {day,salt}); not tenant-scoped, no subject data' },
  'assistant:commitment:by-status': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantAssistantIndexes (ADR 0590 registerTenantPurgeHook, assistant/feature.ts) — listByPrefix(`${tenantId}:`) exact-scans the ixId=`${tenantId}:${status}:${commitmentId}` index (trailing colon prevents org:foo/org:foobar collision)' },
  'assistant:commitment:by-tenant': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantAssistantIndexes (ADR 0590 registerTenantPurgeHook, assistant/feature.ts) — listByPrefix(`${tenantId}:`) exact-scans the ixId=`${tenantId}:${commitmentId}` index; primary assistant:commitment has tenantOf' },
  'billing:checkout': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type CheckoutSession & { tenantId: string } carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'billing:erased-subscription': { bucket: 'EXEMPT', reason: '#5001 (MyndHyve R2): marker of Stripe subscriptions an account self-delete ended, MEANT to outlive the tenant wipe so the customer.subscription.* webhook cannot resurrect the erased tenant\'s billing rows; row is {subscriptionId, at} only (opaque sub_ id + timestamp, no tenant/customer/subject data); host-global kv age-out after 30 days (registerKvAgeOut billing:erased-subscription)' },
  'billing:webhook-event': { bucket: 'EXEMPT', reason: 'Stripe webhook-event dedup marker keyed by eventId; global idempotency, tenant resolved separately, no subject data' },
  'campaign-brief:briefversion': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type BriefVersion carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'campaign-connectors:delivery-state': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type DeliveryStateRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows (ADR 0571 D3)' },
  'campaign-connectors:sync-state': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type SyncStateRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'campaign-intel:pacing': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type PacingMemo carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'campaign-intel:prediction': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type Prediction carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows (ADR 1305 D3)' },
  'campaign-journeys:enrollment': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type JourneyEnrollment carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'funnels:visit': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type FunnelVisit carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows (ADR 1326 P5)' },
  'campaign-orchestration:ad-upload-report': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type AdUploadImportReport carries a top-level tenantId field (ADR 1310 D8) → jsonTenantId reaches it on purgeTenantRows' },
  'campaign-orchestration:campaignversion': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type CampaignVersion carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'capability-firewall:platform-rules': { bucket: 'EXEMPT', reason: 'host-global singleton (key ()=>\'platform\'); no tenant dimension; updatedBy names the operator who saved it (declared PII, erasure tenant-only: a stated gap)' },
  'cdp:destination-sync-run': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type SyncRunRecord carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows (ADR 1268)' },
  'cdp:warehouse-load-approval': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WarehouseApprovalMapRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'chatwidget:anonautowrite:session': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WidgetAnonAutoWriteSession carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'chatwidget:anonwrite:day': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WidgetAnonWriteDay carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'chatwidget:config': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WidgetConfig carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'chatwidget:day': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WidgetDayCount carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'chatwidget:session': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WidgetSession carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'chatwidget:thread': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'ADR 1018 D2/D3: row type VisitorThread carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows; also deleted with its widget (deleteWidgetThreads) and aged out 7 days after its last message (registerKvAgeOut chatwidget:thread)' },
  'chatwidget:threadsum': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'ADR 1018 D3: row type ThreadSummaryRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows; deleted with its thread and widget, aged out with the thread (registerKvAgeOut chatwidget:threadsum)' },
  'chatwidget:tokenidx': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by the chat-widget tenant-purge hook (ADR 0590 registerTenantPurgeHook, chat-widget/feature.ts → purgeTenantWidgetTokens) — enumerates the tenant widgets via listByPrefix(`${tenantId}:`) and deletes each one\'s token-index entry; deleteWidget/rotateWidgetToken keep the index in step on the normal paths so only teardown-surviving widgets need it. KNOWN NARROW RESIDUE (pre-existing, not closed here): a token entry orphaned by a SWALLOWED storage error in rotate/delete (.catch(()=>undefined)) has no widget left to enumerate and no tenant on the row, so no tenant-scoped mechanism can reach it' },
  'claude-code:pairing': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type PairingRecord carries a top-level tenantId field once approved (the only state that names a tenant) → jsonTenantId reaches it on purgeTenantRows; a still-pending row is pre-tenant: its requestedFrom address and label are declared PII, and it ages out in a day (registerKvAgeOut claude-code:pairing, ADR 0785)' },
  'claude-code:pairing-usercode': { bucket: 'EXEMPT', reason: 'host-global user-code → pairing-hash index; exists before any tenant is chosen, names no subject, and ages out in a day (registerKvAgeOut hostGlobal, ADR 0785)' },
  'cms:localegrant': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type CmsLocaleGrant carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'cms:page': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type Page carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'cms:pageexperiment': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type PageExperiment carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'cms:releasetimer': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type ReleaseTimer carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'cms:rollback-held': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type HeldRollback carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'cms:sharedsection': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type SharedSection carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'commerce-connect:webhook-event': { bucket: 'EXEMPT', reason: 'Stripe Connect event dedup marker keyed by event id; global idempotency, no subject data' },
  'commerce:catalog-index-day': { bucket: 'EXEMPT', reason: 'ADR 1110: host-global UTC-day lease for the catalog-index drift repair ({k, day}); no tenant dimension, no subject data' },
  'commerce:order-idem': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type OrderIdemRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'commerce:spend-approval': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type CommerceApprovalMapRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'connections:inbound': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type InboundConfig carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'connections:inbound-session': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by the connections tenant-purge hook (ADR 0590 registerTenantPurgeHook, connections/feature.ts) — enumerates the tenant connections and deletes each connectionId child; the connections-children revoke consumer deletes it on revoke so no orphan survives to teardown' },
  'connections:mcp-reach-pin': { bucket: 'EXEMPT', reason: 'host-global RFC 0199 §B.4 pin keyed by provider|resource (ADR 0753 D5): the verified (resource, issuer, authorize, token) tuple of a provider, identical for every tenant; public endpoint URLs only, no subject data' },
  'connections:oauth-client': { bucket: 'EXEMPT', reason: 'host-global OAuth client registry keyed by provider; secret is BYOK-sealed EncryptedRecord; updatedBy names the operator who saved it (declared PII, erasure tenant-only: a stated gap)' },
  'connections:pairing': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by the connections tenant-purge hook (ADR 0590 registerTenantPurgeHook, connections/feature.ts) — enumerates the tenant connections and unpairs each connectionId; the connections-children revoke consumer unpairs it on revoke so no orphan survives to teardown' },
  'connections:pendingAuth': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type PendingAuth carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'crm:suppression': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type SuppressionEntry carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'devkey:cli-login': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type CliLoginRecord carries a top-level tenantId field once approved (the only state that names a tenant or a subject) → jsonTenantId reaches it on purgeTenantRows; a still-pending row is pre-tenant, holds a machine label and an address only, and ages out in a day (registerKvAgeOut devkey:cli-login, ADR 0799)' },
  'devkey:cli-login-usercode': { bucket: 'EXEMPT', reason: 'host-global user-code → login-hash index; exists before any tenant is chosen, names no subject, and ages out in a day (registerKvAgeOut hostGlobal, ADR 0799)' },
  'documents:canvasmap': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type { key: string; tenantId?: string; documentId: string } sets tenantId on write (documentsService.ts:825) → jsonTenantId reaches it on purgeTenantRows' },
  'documents:doc': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type DocumentRecord carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'documents:template': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type DocumentTemplate carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'documents:version': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type DocumentVersion carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'discovery:embedding-stale': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'ADR 1110 P3: row type StaleRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  // Core-shrink S10.4 (ADR 1241): the seven entity:sysidx* stores moved to host/contentKernel, out of
  // this gate's src/features denominator. Their teardown story moved with them to the host gate
  // (subject-erasure-coverage.test.ts): every row but entity:sysidx-hour is tenant-keyed with a
  // top-level tenantId (tenantTeardownClaim there, checked against the row type); sysidx-hour is a
  // host-global {k, hour} lease with no tenant dimension.
  // Core-shrink W2c (ADR 1241): entity:count, entity:ref-idx and entity:term-idx followed, with the
  // entities service; each has a top-level tenantId (tenantTeardownClaim in the host gate).
  'heartbeat-admin': { bucket: 'EXEMPT', reason: 'host-global singleton (HeartbeatAdminConfig id:\'default\'); operator fleet switch, no tenant dimension; updatedBy names the operator who saved it (declared PII, erasure tenant-only: a stated gap)' },
  'managed-tier': { bucket: 'EXEMPT', reason: 'host-global singleton (ManagedTierConfig id:\'default\', ADR 0990); the operator\'s free-tier provider choice, no tenant dimension; updatedBy names the operator who saved it (declared PII, erasure tenant-only: a stated gap)' },
  'kb:docrev': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type DocRevisionRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'kb:embedusage': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type EmbedUsageRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'kb:reindex': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type ReindexJob carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'kb:veccache': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type VecCacheRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'knowledge-sync:filestate': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type SyncFileState carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'navigation-settings:config': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type StoredMenuConfig carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  // notifications:prefs is AUTO-reachable — its composite key references
  // `.tenantId` (per-(tenant,user)); no map entry needed.
  'orgs:invite': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type OrgInvitation carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'orgs:invite-hashidx': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type { key: string; inviteId: string; tenantId: string; expiresAt: string } carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'portability:import-claims': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type ImportClaim carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'priority-matrix:schedule': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantPriorityMatrix (ADR 0590 registerTenantPurgeHook, feature.ts:51) — five listId::cardId[::voterId]/ev: collections resolved via the tenant priority-matrix:list rows' },
  'priority-matrix:score': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantPriorityMatrix (ADR 0590 registerTenantPurgeHook, feature.ts:51) — five listId::cardId[::voterId]/ev: collections resolved via the tenant priority-matrix:list rows' },
  'priority-matrix:vote': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantPriorityMatrix (ADR 0590 registerTenantPurgeHook, feature.ts:51) — five listId::cardId[::voterId]/ev: collections resolved via the tenant priority-matrix:list rows' },
  'priority:evidence': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantPriorityMatrix (ADR 0590 registerTenantPurgeHook, feature.ts:51) — five listId::cardId[::voterId]/ev: collections resolved via the tenant priority-matrix:list rows' },
  'priority:intake': { bucket: 'REACHABLE_PURGE_HOOK', reason: 'swept by purgeTenantPriorityMatrix (ADR 0590 registerTenantPurgeHook, feature.ts:51) — five listId::cardId[::voterId]/ev: collections resolved via the tenant priority-matrix:list rows' },
  'users:user': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type User carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
  'whatsapp:delivery-failure': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WaDeliveryFailure carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows; the settings page\'s recent-failures view, last four digits only (ADR 1053 D10), 30-day age-out' },
  'whatsapp:dispatch-sid': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WaSidIndex carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows; provider message id → dispatch key, no number or text (ADR 1053 D3), ages out with the ledger (registerKvAgeOut whatsapp:dispatch-sid, 400 days)' },
  'whatsapp:inbound-seen': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WaInboundSeen carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows; the inbound replay claim holds only tenant + connection + provider message id (ADR 1053 D4), 400-day age-out' },
  'whatsapp:status-parked': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type WaParkedStatus carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows; an early delivery status keyed by provider message id, no number (ADR 1053 D3), 1-day age-out' },
  'webinars:sync-state': { bucket: 'REACHABLE_ROW_TENANTID', reason: 'row type SyncStateRow carries a top-level tenantId field → jsonTenantId reaches it on purgeTenantRows' },
};

/** Shrink-only ratchet: the count of un-reachable orphan gaps may only DECREASE.
 *  Each is a low-severity (no raw PII content: pointers/dedup/counts/indexes)
 *  orphan-on-teardown store fixable with a trivial `tenantOf` or a purge-hook. */
const RECORDED_DEBT_BASELINE = 0;

/** ADR 1031 P2 — the host map plus each feature package's declared
 *  `teardownResidualClassification`. A namespace classified twice is a boot of
 *  two owners and fails loudly rather than letting one row silently win. */
let RESIDUAL_CLASSIFICATION: Record<string, { bucket: Bucket; reason: string }> = HOST_RESIDUAL_CLASSIFICATION;
/** The classified namespaces that came from an ADOPTER feature package
 *  (`src/adopter/features/`, ADR 1031). Empty in upstream's own tree. */
let ADOPTER_CLASSIFIED = new Set<string>();
beforeAll(async () => {
  const merged: Record<string, { bucket: Bucket; reason: string }> = { ...HOST_RESIDUAL_CLASSIFICATION };
  const adopter = new Set<string>();
  for (const d of await collectFeatureRatchetDeclarations()) {
    for (const [ns, row] of Object.entries(d.declarations.teardownResidualClassification ?? {})) {
      if (ns in merged) throw new Error(`teardown store '${ns}' is classified twice (host map and ${d.srcRel})`);
      merged[ns] = row;
      if (d.origin === 'adopter') adopter.add(ns);
    }
  }
  RESIDUAL_CLASSIFICATION = merged;
  ADOPTER_CLASSIFIED = adopter;
});

type CatalogDecl = { tenantKey: string; pii: string[]; erasure: string; retention: { kind: string } };
const DENIES_PII = /no subject|not subject PII|no tenant\/subject/i;

/**
 * ADR 1182 P4 (MAN-9) — each classification row against the catalog's
 * declaration for its store. Pure, so the adopter seam can be witnessed with
 * synthetic rows.
 *
 * An ADOPTER row whose store the catalog lacks is NOT a failure: the catalog
 * read here is upstream's COMMITTED `docs/data-catalog.json`, and an adopter's
 * own stores are never in it (ADR 1182 "White-label"; the same rule as
 * `adr1169-data-catalog.test.ts` case 1c, where an operator collection the
 * upstream catalog lacks passes and is reported as undeclared). Comparing such a
 * row against the BUILT catalog would need a full app boot here, so it is
 * returned in `adopterUndeclared` and skipped. An adopter row that IS in the
 * catalog gets every check below, and a first-party row the catalog lacks
 * still fails.
 */
function classificationCatalogDisagreements(
  rows: Record<string, { bucket: Bucket; reason: string }>,
  adopterNs: ReadonlySet<string>,
  decl: ReadonlyMap<string, CatalogDecl | undefined>,
  hookCovered: ReadonlySet<string>,
): { wrong: string[]; adopterUndeclared: string[] } {
  const wrong: string[] = [];
  const adopterUndeclared: string[] = [];
  for (const [ns, { bucket, reason }] of Object.entries(rows)) {
    const d = decl.get(ns);
    if (!d) {
      if (adopterNs.has(ns)) adopterUndeclared.push(ns);
      else wrong.push(`${ns}: not declared in the catalog`);
      continue;
    }
    if (bucket === 'REACHABLE_ROW_TENANTID' && d.tenantKey === 'host-global') wrong.push(`${ns}: REACHABLE_ROW_TENANTID but declared host-global`);
    if (bucket === 'REACHABLE_PURGE_HOOK' && !hookCovered.has(ns)) wrong.push(`${ns}: REACHABLE_PURGE_HOOK but no declared purge hook covers it`);
    if (bucket === 'EXEMPT' && d.tenantKey !== 'host-global' && d.retention.kind !== 'scratch') wrong.push(`${ns}: EXEMPT but declared ${d.tenantKey} with ${d.retention.kind} retention (exempt needs host-global or scratch)`);
    if (bucket === 'EXEMPT' && d.pii.length > 0 && d.erasure === 'not-subject-keyed') wrong.push(`${ns}: EXEMPT from teardown, declares PII ${d.pii.join(',')}, and no erasure`);
    if (d.pii.length > 0 && DENIES_PII.test(reason)) wrong.push(`${ns}: the reason says it holds no subject data, but the catalog declares PII ${d.pii.join(',')}`);
  }
  return { wrong, adopterUndeclared };
}

describe('PROPC-ERASURE-RATCHET-BLINDSPOT — every feature DurableCollection is tenant-teardown-reachable or classified', () => {
  const sites = parseSites();
  const byNs = distinctNamespaces(sites);
  const namespaces = [...byNs.keys()].sort();
  const residual = namespaces.filter((ns) => !isAutoReachable(byNs.get(ns)!));

  it('found a substantial denominator (the parser is not silently empty)', () => {
    // A vacuous parser (0 namespaces) would pass every coverage assertion below.
    // MEASURED 370 distinct namespaces (66 residual) on 0151a8bb2; the floor is
    // measured − 1 (never a multiple of 10). The old `> 250` let a parser that
    // silently lost a third of the stores pass. A change that deletes stores
    // lowers this floor in the same commit, to its own measured − 1.
    // The message prints the measured count, so a run report shows how far the
    // floor sits below the truth (w112: ≈432 by a comment-naive grep).
    expect(namespaces.length, `measured ${namespaces.length} distinct namespaces`).toBeGreaterThanOrEqual(369);
  });

  it('every namespace is auto-reachable (tenantOf / key.tenantId) OR classified with a cited reason', () => {
    const unclassified = residual.filter((ns) => !RESIDUAL_CLASSIFICATION[ns]);
    // A NEW feature store that is neither auto-reachable nor classified fails
    // HERE — the born-red the blindspot never had (proposals-before-#3524 would
    // have landed in this list). Fix: add a `tenantOf`/top-level-tenantId, OR
    // classify it in RESIDUAL_CLASSIFICATION with a cited reason.
    expect(unclassified, `unclassified feature stores (teardown-reachability unknown):\n${unclassified.join('\n')}`).toEqual([]);
  });

  it('the classification map has no dead entries (each classified ns is really residual)', () => {
    // If a store was FIXED (given a tenantOf), it becomes auto-reachable and
    // leaves `residual` — its map entry must be removed in the same change.
    const residualSet = new Set(residual);
    const dead = Object.keys(RESIDUAL_CLASSIFICATION).filter((ns) => !residualSet.has(ns));
    expect(dead, `stale RESIDUAL_CLASSIFICATION entries (now auto-reachable or renamed — remove them):\n${dead.join('\n')}`).toEqual([]);
  });

  it('RECORDED_DEBT is shrink-only (un-reachable orphan gaps may only decrease)', () => {
    const debt = residual.filter((ns) => RESIDUAL_CLASSIFICATION[ns]?.bucket === 'RECORDED_DEBT');
    expect(debt.length, `teardown-orphan debt rose above the baseline; new gaps:\n${debt.join('\n')}`).toBeLessThanOrEqual(RECORDED_DEBT_BASELINE);
  });
});

describe('ADR 1182 P4 (MAN-9) — every classification row agrees with the data catalog', () => {
  // The rows above are hand-written; the catalog is declared beside each store and
  // generated (docs/data-catalog.json, equal to the built one per adr1169-data-catalog).
  // A row whose bucket or reason contradicts its store's declaration is a stale claim.
  // Found on adding this: analytics:replay-toggle-writes was EXEMPT as "no subject data"
  // while the catalog declares its rows PII with an eraser (CHAN-F19 #12).
  const catalog = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'data-catalog.json'), 'utf8')) as {
    entries: { namespace: string; declaration?: CatalogDecl }[]; purgeHooks: { id: string; covers: string[] }[];
  };
  const decl = new Map(catalog.entries.map((e) => [e.namespace, e.declaration]));
  const hookCovered = new Set(catalog.purgeHooks.flatMap((h) => h.covers));

  it('each bucket is consistent with its declaration', () => {
    const { wrong, adopterUndeclared } = classificationCatalogDisagreements(RESIDUAL_CLASSIFICATION, ADOPTER_CLASSIFIED, decl, hookCovered);
    if (adopterUndeclared.length > 0) {
      process.stdout.write(`your classified stores, not in the upstream catalog (${adopterUndeclared.length}): ${adopterUndeclared.join(', ')}\n`);
    }
    expect(wrong, wrong.join('\n')).toEqual([]);
  });

  // The adopter seam, witnessed with synthetic rows (ADR 1182 "White-label").
  const synthDecl = new Map<string, CatalogDecl | undefined>([
    ['fixture:declared-adopter', { tenantKey: 'host-global', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational' } }],
  ]);
  const row = (bucket: Bucket) => ({ bucket, reason: 'row type carries a top-level tenantId field' });

  it('an adopter row whose store upstream\'s catalog lacks passes, and is reported', () => {
    const r = classificationCatalogDisagreements({ 'fixture:adopter-own': row('REACHABLE_ROW_TENANTID') }, new Set(['fixture:adopter-own']), synthDecl, new Set());
    expect(r.wrong).toEqual([]);
    expect(r.adopterUndeclared).toEqual(['fixture:adopter-own']);
  });

  it('a first-party row whose store the catalog lacks still fails', () => {
    const r = classificationCatalogDisagreements({ 'fixture:first-party-unknown': row('REACHABLE_ROW_TENANTID') }, new Set(), synthDecl, new Set());
    expect(r.wrong).toEqual(['fixture:first-party-unknown: not declared in the catalog']);
    expect(r.adopterUndeclared).toEqual([]);
  });

  it('an adopter row that IS in the catalog still gets every check (a contradictory bucket fails)', () => {
    const r = classificationCatalogDisagreements({ 'fixture:declared-adopter': row('REACHABLE_ROW_TENANTID') }, new Set(['fixture:declared-adopter']), synthDecl, new Set());
    expect(r.wrong).toEqual(['fixture:declared-adopter: REACHABLE_ROW_TENANTID but declared host-global']);
    expect(r.adopterUndeclared).toEqual([]);
  });
});

describe('PROPC-ERASURE-RATCHET-BLINDSPOT — the mechanism the map rests on (runtime witness)', () => {
  beforeAll(async () => {
    initHostExtPersistence(await openStorage('memory://'));
  });

  const TENANT = 'org:teardown-witness';

  it('a NO-tenantOf, nested-tenant collection SURVIVES teardown (the failure mode is real)', async () => {
    // The exact proposals-before-#3524 shape: tenant nested at owner.tenant, no
    // top-level tenantId field, no tenantOf resolver.
    interface NestedRow {
      k: string;
      owner: { tenant: string };
      pii: string;
    }
    const nested = new DurableCollection<NestedRow>(
      'test:teardown-witness-nested',
      (r) => `${r.owner.tenant}::${r.k}`,
    );
    await nested.put({ k: 'x', owner: { tenant: TENANT }, pii: 'alice@example.com' });
    expect(await nested.get(`${TENANT}::x`)).not.toBeNull();

    await purgeTenantHostExt(TENANT);

    // UNREACHABLE — jsonTenantId probes only a top-level `tenantId`, finds none,
    // so the row (and its PII) SURVIVES. This is what a missing tenantOf costs.
    expect(await nested.get(`${TENANT}::x`)).toEqual({ k: 'x', owner: { tenant: TENANT }, pii: 'alice@example.com' });
  });

  it('a tenantOf-armed collection IS purged on teardown', async () => {
    // The SAME nested shape as the case above, so only the `tenantOf` resolver
    // can reach it: a top-level `tenantId` here would also be found by the
    // `jsonTenantId` fallback, and the case could not tell the two signals apart.
    interface NestedArmedRow {
      k: string;
      owner: { tenant: string };
    }
    const armed = new DurableCollection<NestedArmedRow>(
      'test:teardown-witness-armed',
      (r) => `${r.owner.tenant}::${r.k}`,
      undefined,
      (r) => r.owner.tenant,
    );
    await armed.put({ k: 'x', owner: { tenant: TENANT } });
    expect(await armed.get(`${TENANT}::x`)).not.toBeNull();

    await purgeTenantHostExt(TENANT);

    expect(await armed.get(`${TENANT}::x`)).toBeNull();
  });
});

describe('PROPC-ERASURE-RATCHET-BLINDSPOT — the detection signals are not vacuous (self-sabotage)', () => {
  it('keyRefsTopLevelTenantId flags a top-level tenantId key and REJECTS a nested-tenant key', () => {
    expect(keyRefsTopLevelTenantId('(s) => `${s.tenantId}:${s.id}`')).toBe(true);
    expect(keyRefsTopLevelTenantId('(r) => r.tenantId')).toBe(true);
    // The proposals shape — the tenant is nested, so this MUST NOT read as reachable.
    expect(keyRefsTopLevelTenantId('(p) => `${p.owner.tenant}::${p.id}`')).toBe(false);
    expect(keyRefsTopLevelTenantId('(w) => w.widgetId')).toBe(false);
  });

  it('the tenantOf (4th-arg) parser distinguishes an armed from an unarmed construction', () => {
    const src =
      "const a = new DurableCollection<T>('x:armed', (r) => r.id, undefined, (r) => r.tenantId);\n" +
      "const b = new DurableCollection<T>('x:unarmed', (r) => r.id);\n" +
      "const c = new DurableCollection<T>('x:explicit-undefined', (r) => r.id, undefined, undefined);\n" +
      "const d = new DurableCollection<Record<string, T>>('x:nested-generic', (r) => r.id);\n";
    const found: Record<string, boolean> = {};
    for (const s of parseSource(src, 'fixture.ts')) found[s.ns] = s.hasTenantOf;
    // The exact set: a nested type argument must not hide a store (`x:nested-generic`).
    expect(found).toEqual({
      'x:armed': true,
      'x:unarmed': false,
      'x:explicit-undefined': false,
      'x:nested-generic': false,
    });
  });
});
