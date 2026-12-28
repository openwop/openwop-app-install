/**
 * ADR 1227 D1–D3 (PRV-5) — privacy, proven end to end.
 *
 * Boots the app once on a SQLite file and runs, against the real doors:
 *   1. seed — every seed in `test/privacy-seeds/` writes rows about one fresh
 *      subject through its feature's own service functions, in the home
 *      workspace and in a second workspace;
 *   2. seed check — each covered namespace's evidence is in the raw rows;
 *   3. export — the admin door (`GET …/consent/orgs/:org/subjects/:key/export`):
 *      nothing failed, nothing truncated, every `eraser` namespace's evidence is
 *      in the document, and nothing from the second workspace is;
 *   4. erase — the consent erase door (`DELETE …/subjects/:key`): nothing failed;
 *   5. scan — every row of every table, and every file, under the data
 *      directory: no marker (user id, email, run tag) anywhere, apart from the
 *      named D2 residue;
 *   6. export again — every section empty, apart from the request log;
 *   7. the second workspace — untouched, and a legal hold there refuses erasure
 *      with nothing deleted while its export still answers;
 *   8. teardown — the `tenant-only` canaries outlive the subject erasure by
 *      name and are gone once the workspace is torn down;
 *   9. the D3 seed ratchet — every PII namespace is SEEDED, SEED_DEBT or
 *      SEED_EXEMPT, and SEED_DEBT only shrinks;
 *  10. under-declared — no `pii: []` namespace held a marker after seeding.
 *
 * Red when: an eraser a seed depends on is unregistered (4 and 5); its
 * exporter is unregistered (3); a seed writes nothing (2); a PII namespace
 * appears with no seed and no list entry, or SEED_DEBT grows or goes stale (9);
 * erasure crosses into the second workspace or ignores a legal hold (7).
 */
// proofline-kit: asserts behaviour through the real export and erase HTTP doors and the raw rows on disk; the catalog read only picks which namespaces to check.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDataCatalog, type CollectionDeclaration } from '../src/host/dataCatalog.js';
import { purgeTenantHostExt } from '../src/host/hostExtPersistence.js';
import { clearRetentionHold, setRetentionHold } from '../src/host/retentionHold.js';
import { subjectExportCoverage, type SubjectExportResult } from '../src/host/subjectExport.js';
import { configureKmsClient, createLocalAesKmsClient, isKmsConfigured } from '../src/byok/kmsEncryption.js';
import { PRIVACY_SEEDS, SUPERADMIN_SEEDS } from './privacy-seeds/index.js';
import { canaryFor, probeFor, rawUserId, type Evidence, type PrivacySubject, type SeedContext, type SeedHttp } from './privacy-seeds/kit.js';
import { describeHit, scanDataDir, type Markers, type ScanHit } from './privacy-seeds/scan.js';

// ── D2: what "empty after erase" excludes. Fixed by review, not a ratchet. ──

/** `audit_log` keeps rows about the subject's actions under the OPAQUE user id
 *  (ADR 1165 D5). Only the `userId` marker may appear there; an email or the run
 *  tag in it is a finding. */
const D2_AUDIT_LOG_TABLE = 'audit_log';
/** MEASURED by P1 (2026-12-10): namespaces whose eraser keeps the row and the
 *  OPAQUE user id by design, scrubbing every other personal field. Only the
 *  `userId` marker may remain in them; an email or the run tag is a finding. */
const D2_OPAQUE_ID_NAMESPACES: ReadonlyMap<string, string> = new Map([
  ['users:user', 'userEraser scrubs email and displayName and keeps the account row (id, principal, status): the consent DSAR erases a person\'s data in a workspace, it does not delete their sign-in, which is the users erase door (ADR 0833 D3)'],
  ['access-members', 'the membership eraser redacts email and displayName in place and keeps the opaque subject key and role "for org integrity" (ADR 0464, subject-erasure-coverage ERASED map)'],
  ['access-deactivated-members', 'the same eraser, the same redaction, for a membership the org deactivated and kept (ADR 0815 D7)'],
]);
/** MEASURED by P1 (2026-12-10), ruled by review: a store that keeps the subject's
 *  EMAIL after erasure, with its legal basis. Only the `email` marker may remain:
 *  the user id may not (the eraser redacts `actor`), and nor may the run tag (the
 *  canary in the free-text `note`).
 *  Follow-up recorded in ADR 1227: store the address hashed (a key change). */
const D2_EMAIL_KEPT_NAMESPACES: ReadonlyMap<string, string> = new Map([
  ['crm:suppression', 'keeping the suppression record is what honours the unsubscribe: "A suppression row is the mechanism that HONOURS an unsubscribe, a bounce or a spam complaint: the address is the key an egress path looks up. Deleting it on erasure would make the person mailable again — erasing the record of a refusal by removing the refusal. So the address stays and the free-text context (`note`, `actor`) is redacted" (features/crm/erasure.ts:25-32); GDPR Art. 17(3)(b)/(e) and Art. 21(3)'],
]);
/** MEASURED by P1, ruled by review (2026-12-10): an OPEN veto window keeps its
 *  frozen notify spec, even when it names the erased subject, because `mayVeto`
 *  reads eligibility from it; stripping the only named vetoer would let the step
 *  proceed at its deadline with nobody able to stop it. After the window closes
 *  the id is kept until a repeat erasure request, the campaign's deletion, or
 *  tenant teardown; no automatic pass scrubs it. Only the `userId` marker
 *  may remain, and only in a row whose status is `open`. */
const D2_OPEN_VETO_WINDOWS = {
  namespace: 'autonomy:veto',
  why: 'an open window\'s notify spec is who may veto it (campaign-orchestration `mayVeto`); after close the id is kept until a repeat erasure request, the campaign\'s deletion, or tenant teardown; no automatic pass scrubs it (host/autonomyPolicy/veto.ts `notifyNames`; ADR 1227 follow-up)',
} as const;
/** The second export (D1 step 6): the sections that may still answer after
 *  erasure, each with why. The request log (ADR 1178 D5) is the ADR's one entry;
 *  the rest were MEASURED by P1 and hold no email and no run tag (asserted). */
const D2_SECOND_EXPORT_ALLOWED: ReadonlyMap<string, { sections: readonly string[]; why: string }> = new Map([
  ['exportSubjectDsarRequests', { sections: ['dataSubjectRequests'], why: 'the answered request is the controller\'s proof, matched by tenant-salted hash (ADR 1178 D5)' }],
  ['exportConsentSubject', { sections: ['consentErasure'], why: 'the erasure tombstone (erasedAt only, hash-keyed) that stops a re-grant without a new opt-in (ADR 0657 D7, ADR 0849 D3)' }],
  ['exportAmbientWorkGraphSubject', { sections: ['workGraphPause'], why: 'the eraser writes an `erased` suppression row FIRST so the next sweep does not mine the subject\'s runs again (ADR 0930 D5/A1); it holds a hashed principal and a reason' }],
  ['userExporter', { sections: ['account'], why: 'the account row D2_OPAQUE_ID_NAMESPACES keeps (users:user), without email or display name' }],
  ['exportAutonomyPolicySubject', { sections: ['autonomyVetoWindowsNamed'], why: 'the open veto windows D2_OPEN_VETO_WINDOWS keeps naming the subject (id, campaign, status only)' }],
  ['exportSubjectAccessControl', { sections: ['orgMemberships', 'orgMembershipsDeactivated'], why: 'the membership rows D2_OPAQUE_ID_NAMESPACES keeps (access-members, access-deactivated-members), its personal fields `[erased]`' }],
]);

// ── D3: the seed ratchet. ──

/** PII namespaces with no seed yet. SHRINK-ONLY: the test fails when a name is
 *  added (the ceiling) and when a listed name is now seeded (it is then in two
 *  sets). Measured when P1 landed; P2 empties it by owner. */
const SEED_DEBT: readonly string[] = [
  'advisory:board', 'agent-author:draft-stash', 'agent-deployment-policies', 'ambient-work-graph:pause',
  'ambient-work-graph:suggestions', 'analytics:event', 'analytics:identity-link', 'analytics:replay',
  'analytics:replay-org-eligibility', 'analytics:replay-playback-grant', 'analytics:replay-subject',
  'analytics:replay-toggle-writes', 'app-builder:sync-binding', 'assistant:commitment', 'assistant:decision',
  'assistant:meeting', 'assistant:pending-action', 'assistant:stakeholder', 'bi:metric', 'brand:audit',
  'brand:brand', 'brand:font', 'brand:workspace-identity', 'builder-pair:context', 'builder-pair:room',
  'builder-pair:suggestion', 'byok:copilot-oauth-pending', 'cad:mesh', 'campaign-brief:ad-angle',
  'campaign-brief:brief', 'campaign-brief:briefversion', 'campaign-brief:hook', 'campaign-brief:persona',
  'campaign-brief:targeting-pack', 'campaign-brief:voc-evidence', 'campaign-connectors:connector-settings',
  'campaign-connectors:conversion', 'campaign-intel:attribution-settings', 'campaign-intel:realloc-plan',
  'campaign-intel:spend-cap', 'campaign-intel:utm-alias', 'campaign-intel:utm-policy',
  'campaign-journeys:enrollment', 'campaign-journeys:send-policy', 'campaign-ops:agent-binding',
  'campaign-ops:approval-link', 'campaign-ops:asset', 'campaign-ops:changeset', 'campaign-ops:client',
  'campaign-ops:client-approver', 'campaign-ops:client-context-sources', 'campaign-ops:client-decision',
  'campaign-ops:client-note-proposal', 'campaign-ops:intake', 'campaign-ops:intake-bytes', 'campaign-ops:job',
  'campaign-ops:report', 'campaign-ops:report-def', 'campaign-ops:report-link', 'campaign-ops:request',
  'campaign-orchestration:campaign', 'campaign-orchestration:campaignversion', 'campaign-orchestration:variantset',
  'campaign-playbooks:agency-layer', 'campaign-playbooks:draft', 'campaign-playbooks:install',
  'campaign-playbooks:rollout', 'campaign-playbooks:version', 'capability-firewall:platform-rules',
  'capability-firewall:rules', 'cdp:collected-event', 'cdp:segment-snapshot', 'cdp:visitor-event',
  'cdp:visitor-event-of', 'channel-ingress:conversation', 'channel-ingress:pending', 'channel-ingress:reply',
  'channel-ingress:sender', 'channel-ingress:sender-thread', 'channel-ingress:settings', 'channel-ingress:thread',
  'chatwidget:config', 'chatwidget:thread', 'chatwidget:threadsum', 'claude-code:device', 'claude-code:pairing',
  'claude-code:task', 'claude-code:terminal', 'cms:localegrant', 'cms:page', 'cms:pageexperiment', 'cms:pageversion',
  'cms:sharedsection', 'commerce-connect:listing-tombstone', 'commerce-connect:paid-listing', 'commerce:affiliate',
  'commerce:cart', 'commerce:order', 'commerce:price-list', 'commerce:product', 'commerce:product-sub',
  'commerce:quote', 'commerce:quote-revision', 'commerce:refund', 'commerce:saved-pm', 'commerce:stock-movement',
  'commerce:ucp-purchase', 'commissions:commission-plan', 'commissions:commission-statement',
  'commissions:deal-claim', 'computer-use:browser-presence', 'computer-use:session', 'connections:connection',
  'connections:oauth-client', 'connections:pairing', 'connections:pendingAuth', 'connections:secret-tombstone',
  'conversation-tools:approval', 'creative-briefs:brief', 'creative-briefs:grounding-settings',
  'creative-briefs:render', 'creative-briefs:version', 'creative-video:job', 'creative-video:likeness-consent',
  'crm:territory', 'crm:territory-model', 'crm:territory-quota', 'crm:territory-rule', 'csm:account',
  'dashboardbriefing', 'dashboardlayout', 'dashboardnote', 'dealers:registration', 'devkey:cli-login',
  'devkey:policy', 'devkey:record', 'discovery:collection', 'discovery:merch-rule', 'documents:doc',
  'documents:template', 'documents:version', 'email:campaign', 'email:engagement', 'email:engagement-by-contact',
  'email:engagement-token', 'email:sendlog', 'email:settings', 'email:soft-bounce-count', 'email:template',
  'email:template-version', 'email:topic', 'entity:record', 'entity:sysidx', 'entity:sysidx-manifest', 'entity:type',
  'env:promotion', 'env:snapshot', 'evals:arena-match', 'funnels:funnel', 'goals', 'heartbeat-admin',
  'insights:config', 'intent-ledger:ledgers', 'job-search:answer', 'job-search:attestation',
  'job-search:campaign-day', 'job-search:campaign-queue', 'job-search:draft', 'job-search:followup',
  'job-search:parked-question', 'job-search:steering', 'kb:collection', 'kb:docrev', 'kb:document', 'kb:enrichcache',
  'kb:veccache', 'knowledge-sync:source', 'managed-tier', 'manual-tests:run', 'marketplace:pack-disable',
  'marketplace:review', 'media:asset', 'media:collection', 'memextract:grant', 'modelrouter:config',
  'navigation-settings:config', 'notebook-source-summary', 'notifications:prefs', 'orgs:invite', 'podcast-episode',
  'podcast-episode-profile', 'podcast-speaker-profile', 'podcasts:show', 'portability:import-claims',
  'priority:evidence', 'priority:intake', 'priority:score-change',
  'production:plan', 'production:vendor', 'profiles:profile', 'profiles:ws-share', 'projects:client-thread',
  'projects:memory-proposal', 'projects:project', 'promotions:promo', 'prompts:entry', 'prompts:entry-version',
  'proposals', 'publishing:seo', 'reco:placement', 'sales-maps:geocode', 'schedchat:config', 'service-desk:config',
  'settings:byok-usage', 'settings:user-prefs', 'sharing:link', 'social:post', 'strategy:cadence',
  'strategy:checkin', 'strategy:record', 'strategy:revision', 'structured-handoffs:approval-handoffs',
  'team-ledger:deltas', 'team-ledger:ledgers', 'team-ledger:seen', 'team-ledger:suggester-queue',
  'team-ledger:suggestions', 'tutorial-progress', 'users:canonical', 'voice-realtime-session', 'voice:session',
  'walkthrough-progress', 'webinars:pending-push', 'whatsapp:attestation', 'whatsapp:conversation',
  'whatsapp:delivery-failure', 'whatsapp:dispatch', 'whatsapp:dispatch-sid', 'workspace-operator-activation',
];
/** Measured 2026-12-10 when P1 landed (245). Lower it when you seed one; never raise it. */
const SEED_DEBT_CEILING = 239;

/** The SEED_EXEMPT names as reviewed (8, 2026-12-10). Both lists change together. */
const SEED_EXEMPT_PINNED: readonly string[] = [
  'collab:attachment-bytes', 'crm:company', 'crm:deal', 'crm:lead-rr', 'crm:lead-sla-rung', 'crm:sender-health-seen',
  'experiments:first-exposure', 'security:breakglass-burn',
];
/** PII namespaces that cannot hold a subject-keyed row in a test (or a marker
 *  the scan can read), with the reason a reviewer accepted. Measured 2026-12-10. */
const SEED_EXEMPT: ReadonlyMap<string, string> = new Map<string, string>([
  ['experiments:first-exposure', 'the row key is sha256(experiment salt + unit key) and the row holds only the arm, the epoch and the instant: no field can carry a marker, so the scan cannot see it (eraseExperimentFirstExposures recomputes the hash)'],
  ['crm:sender-health-seen', 'the row holds only a hash of the address, so no field can carry a marker; a real row is written as a side effect of the crm-sender-state seed and erased with it'],
  ['crm:lead-rr', 'the pool id is a tenant-salted hash of the owner and the row holds only hashes: no field can carry a marker'],
  ['crm:lead-sla-rung', 'the notice row holds only a recipient hash: no field can carry a marker'],
  ['collab:attachment-bytes', 'the file bytes are stored base64-encoded, so a marker never appears as text; the row is deleted with its collab:attachment row, which is seeded (host-collab-portal-content)'],
  ['crm:company', 'legacy read-only store: companies are written to the content kernel now and nothing writes this namespace'],
  ['crm:deal', 'legacy read-only store: deals are written to the content kernel now and nothing writes this namespace'],
  ['security:breakglass-burn', 'a burned break-glass token: a token hash and a client IP, no subject key, so no subject-keyed row can be written (tenant-only, torn down with the workspace)'],
]);

// ── HTTP ──

interface Res<T> { status: number; body: T | undefined }
function client(base: () => string): SeedHttp & { cookie(): string } {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) {
      const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!;
    }
    const text = res.status === 204 ? '' : await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as T) : undefined };
  };
  return {
    get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b),
    delete: (p) => call('DELETE', p), cookie: () => cookie,
  };
}

interface LoginBody { tenantId?: string; user?: { tenantId?: string; userId?: string } }
type ExportBody = SubjectExportResult & { ok: boolean };
interface EraseBody { ok: boolean; erasure: { failed: number; failedFeatures: string[]; missing: string[]; rowsTouched: number } }

const hex = (n: number): string => randomBytes(n).toString('hex');

describe('ADR 1227 PRV-5 — export, erase, scan the whole store, export again', () => {
  let server: http.Server;
  let BASE = '';
  const base = (): string => BASE;
  let dataDir = '';
  const tag = `prv${hex(6)}`;
  const probeSalt = hex(8);
  let markers: Markers;
  let home: PrivacySubject;
  let other: PrivacySubject;
  let homeAdmin: ReturnType<typeof client>;
  let otherAdmin: ReturnType<typeof client>;
  let superAdmin: ReturnType<typeof client>;
  let superTenant: { tenantId: string; orgId: string };
  const evidence: { home: Evidence[]; other: Evidence[] } = { home: [], other: [] };
  let afterSeed: ScanHit[] = [];
  let afterErase: ScanHit[] = [];
  /** Set once the post-erasure scan has run. Steps 5, 7 and 8 refuse to read an
   *  unset scan: an empty one would pass them vacuously (the eraser sabotage
   *  found this — step 4 failed first, and step 5 then passed over nothing). */
  let erasureScanned = false;
  let firstExport: ExportBody | undefined;

  const ctxFor = (role: 'home' | 'other'): SeedContext => ({
    subject: role === 'home' ? home : other,
    role,
    canary: (ns) => canaryFor(tag, ns, role),
    probe: (ns) => probeFor(probeSalt, ns, role),
    admin: role === 'home' ? homeAdmin : otherAdmin,
  });
  const subjectPath = (s: PrivacySubject, suffix = ''): string =>
    `/host/openwop-app/consent/orgs/${encodeURIComponent(s.orgId)}/subjects/${encodeURIComponent(s.userId)}${suffix}`;
  const catalogDecl = (): Map<string, CollectionDeclaration> => {
    const m = new Map<string, CollectionDeclaration>();
    for (const e of buildDataCatalog().entries) if (e.declaration) m.set(e.namespace, e.declaration);
    return m;
  };
  /** Which workspace a hit belongs to. A hit that cannot be placed counts as the
   *  home workspace's (fail closed: residue is never explained away). */
  const placeOf = (h: ScanHit): 'home' | 'other' => {
    if (h.tenantId === other.tenantId) return 'other';
    if (h.tenantId === home.tenantId) return 'home';
    const otherCanary = new RegExp(`PRV5-${tag}-o[0-9a-f]{10}`);
    const homeCanary = new RegExp(`PRV5-${tag}-[0-9a-f]{10}`);
    const namesOther = h.text.includes(other.tenantId) || (h.key?.includes(other.tenantId) ?? false) || otherCanary.test(h.text);
    const namesHome = h.text.includes(home.tenantId) || (h.key?.includes(home.tenantId) ?? false) || homeCanary.test(h.text);
    return namesOther && !namesHome ? 'other' : 'home';
  };
  /** The catalog namespace of a feature-store row: its `ns` column, or, for a row
   *  without one (a `hostextidx:` tenant-index marker, an older content row), the
   *  longest declared namespace its key starts with. */
  let declaredNamespaces: string[] = [];
  const nsOf = (h: ScanHit): string | null => {
    if (h.table !== 'host_ext_kv') return null;
    if (h.namespace) return h.namespace;
    const m = /^(hostext|hostextidx):/.exec(h.key ?? '');
    if (!m) return null;
    const rest = (h.key ?? '').slice(m[0].length);
    return declaredNamespaces.find((ns) => rest.startsWith(`${ns}:`)) ?? null;
  };
  const inNamespace = (h: ScanHit, ns: string): boolean => nsOf(h) === ns;
  /** The `status` field of a feature-store row's stored JSON (`host_ext_kv.v`). */
  const storedRowStatus = (h: ScanHit): string | null => {
    try {
      const row: unknown = JSON.parse(h.text);
      const v = row !== null && typeof row === 'object' ? Reflect.get(row, 'v') : undefined;
      if (typeof v !== 'string') return null;
      const stored: unknown = JSON.parse(v);
      const status = stored !== null && typeof stored === 'object' ? Reflect.get(stored, 'status') : undefined;
      return typeof status === 'string' ? status : null;
    } catch {
      return null;
    }
  };
  const evidenceFound = (hits: ScanHit[], e: Evidence, place: 'home' | 'other'): boolean =>
    hits.some((h) => inNamespace(h, e.namespace) && placeOf(h) === place && (e.kind === 'canary'
      ? h.text.includes(e.value)
      : h.markers.includes('userId') && h.text.includes(e.probe)));

  beforeAll(async () => {
    // A connection's or BYOK secret in a signed-in workspace needs KMS; the local
    // AES test client is the `byok-kms.test.ts` precedent. Set before any seed.
    if (!isKmsConfigured()) configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
    dataDir = mkdtempSync(join(tmpdir(), 'openwop-adr1227-'));
    const dsn = `sqlite://${join(dataDir, 'openwop.db')}`;
    process.env.OPENWOP_STORAGE_DSN = dsn;
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    const { createApp } = await import('../src/index.js');
    const app = await createApp({ port: 0, storageDsn: dsn, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });

    const login = async (c: ReturnType<typeof client>, body: Record<string, unknown>): Promise<{ userId: string; tenantId: string }> => {
      const r = await c.post<LoginBody>('/host/openwop-app/test/login', body);
      if (r.status !== 201) throw new Error(`login: ${r.status} ${JSON.stringify(r.body)}`);
      return { userId: r.body?.user?.userId ?? '', tenantId: r.body?.user?.tenantId ?? r.body?.tenantId ?? '' };
    };
    const workspace = async (c: ReturnType<typeof client>): Promise<{ tenantId: string; orgId: string }> => {
      const me = await login(c, { email: `prv5-admin-${hex(5)}@privacy.test` });
      const org = await c.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'PRV-5' });
      if (org.status !== 201) throw new Error(`org: ${org.status} ${JSON.stringify(org.body)}`);
      return { tenantId: me.tenantId, orgId: org.body!.orgId };
    };
    homeAdmin = client(base);
    otherAdmin = client(base);
    superAdmin = client(base);
    const h = await workspace(homeAdmin);
    const o = await workspace(otherAdmin);
    const s = await workspace(superAdmin);
    superTenant = s;
    // The subject signs in to the home workspace: a real user row, with the email
    // the userId → email resolver expands to.
    const email = `prv5-${hex(6)}@privacy.test`;
    const subject = await login(client(base), { email, tenantId: h.tenantId });
    expect(subject.userId).toMatch(/^user:[0-9a-f]{32}$/);
    home = { ...h, userId: subject.userId, email, tag };
    other = { ...o, userId: subject.userId, email, tag };
    markers = { userId: rawUserId(subject.userId), email, tag };
    declaredNamespaces = [...catalogDecl().keys()].sort((a, b) => b.length - a.length);
  }, 300_000);
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  it('1. every seed writes its rows in both workspaces, and returns evidence for exactly what it covers', async () => {
    // One seed's failure is reported by name and does not stop the others.
    const failures: string[] = [];
    for (const seed of PRIVACY_SEEDS) {
      try {
        const got = await seed.run(ctxFor('home'));
        const named = got.map((e) => e.namespace).sort();
        if (JSON.stringify(named) !== JSON.stringify([...seed.covers].sort())) {
          failures.push(`${seed.id}: evidence ${named.join(',')} vs covers ${[...seed.covers].sort().join(',')}`);
          continue;
        }
        evidence.home.push(...got);
        if (seed.otherTenant !== false) evidence.other.push(...await seed.run(ctxFor('other')));
      } catch (err) {
        failures.push(`${seed.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    afterSeed = scanDataDir(dataDir, markers).hits;
    expect(failures, 'seeds that failed').toEqual([]);
  }, 120_000);

  it('2. seed check: every covered namespace holds its evidence in the raw rows', () => {
    const missing = [
      ...evidence.home.filter((e) => !evidenceFound(afterSeed, e, 'home')).map((e) => `home ${e.namespace}`),
      ...evidence.other.filter((e) => !evidenceFound(afterSeed, e, 'other')).map((e) => `other ${e.namespace}`),
    ];
    expect(missing, 'a seed wrote nothing the scan can find').toEqual([]);
  });

  it('3. export through the admin door: nothing failed or truncated, every eraser namespace is in it, the other workspace is not', async () => {
    const r = await homeAdmin.get<ExportBody>(subjectPath(home, '/export'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    firstExport = r.body!;
    expect(firstExport.failedExporters).toEqual([]);
    expect(firstExport.failed).toBe(0);
    expect(firstExport.parts.filter((p) => p.truncated.length > 0).map((p) => p.exporter)).toEqual([]);
    const text = JSON.stringify(firstExport);
    const decl = catalogDecl();
    const exempt = new Set(subjectExportCoverage().exempt.map((x) => x.eraser));
    const eraserNs = evidence.home.filter((e) => decl.get(e.namespace)?.erasure === 'eraser');
    const absent = eraserNs
      .filter((e) => e.exportExemptBy === undefined)
      .filter((e) => !text.includes(e.kind === 'canary' ? e.value : e.probe))
      .map((e) => e.namespace);
    expect(absent, 'namespaces whose evidence the export does not return').toEqual([]);
    // A reviewed exemption is accepted only while the live coverage report lists it.
    const unlisted = eraserNs.filter((e) => e.exportExemptBy !== undefined && !exempt.has(e.exportExemptBy)).map((e) => `${e.namespace} (${e.exportExemptBy})`);
    expect(unlisted, 'an export exemption the live coverage report does not list').toEqual([]);
    expect(text).not.toMatch(new RegExp(`PRV5-${tag}-o`));
    for (const e of evidence.other) if (e.kind === 'subject') expect(text, e.namespace).not.toContain(e.probe);
  }, 120_000);

  it('4. erase through the consent erase door: nothing failed', async () => {
    const r = await homeAdmin.delete<EraseBody>(subjectPath(home));
    // Scan FIRST, so a failed erasure still leaves step 5 something to judge.
    afterErase = scanDataDir(dataDir, markers).hits;
    erasureScanned = true;
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body?.erasure.failedFeatures).toEqual([]);
    expect(r.body?.erasure.failed).toBe(0);
    expect(r.body?.ok).toBe(true);
  }, 120_000);

  it('5. scan: no marker remains in the home workspace outside the D2 residue', () => {
    expect(erasureScanned, 'the post-erasure scan never ran').toBe(true);
    expect(afterSeed.length, 'the seeded store held markers (non-vacuous)').toBeGreaterThan(0);
    const decl = catalogDecl();
    const residue = afterErase.filter((h) => placeOf(h) === 'home').filter((h) => {
      // D2 — the audit trail keeps the opaque user id only.
      if (h.table === D2_AUDIT_LOG_TABLE && h.markers.every((m) => m === 'userId')) return false;
      // D2 (measured) — stores that keep the row under the opaque user id only.
      const ns = nsOf(h);
      if (ns && D2_OPAQUE_ID_NAMESPACES.has(ns) && h.markers.every((m) => m === 'userId')) return false;
      // D2 (ruled) — the suppression row keeps the address; never the note's tag.
      if (ns && D2_EMAIL_KEPT_NAMESPACES.has(ns) && h.markers.every((m) => m === 'email')) return false;
      // D2 (ruled) — an open veto window keeps the notify spec that names its vetoers.
      if (ns === D2_OPEN_VETO_WINDOWS.namespace && h.markers.every((m) => m === 'userId') && storedRowStatus(h) === 'open') return false;
      // D2 — a `tenant-only` namespace (its rows and its index markers) keeps its
      // rows until teardown (step 8).
      if (ns && decl.get(ns)?.erasure === 'tenant-only') return false;
      return true;
    });
    expect(residue.map(describeHit), 'marker(s) left after erasure').toEqual([]);
  });

  it('6. export again: every section is empty apart from the request log', async () => {
    const r = await homeAdmin.get<ExportBody>(subjectPath(home, '/export'));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body!.failed).toBe(0);
    const answering = r.body!.parts.flatMap((p) => Object.entries(p.sections).filter(([, rows]) => rows.length > 0).map(([s]) => `${p.exporter}.${s}`));
    const unexpected = answering.filter((x) => {
      const [exporter, section] = x.split('.') as [string, string];
      return !(D2_SECOND_EXPORT_ALLOWED.get(exporter)?.sections.includes(section) ?? false);
    });
    expect(unexpected, 'sections still answering after erasure').toEqual([]);
    expect(answering.some((x) => x.startsWith('exportSubjectDsarRequests.')), 'the request log answers (ADR 1178)').toBe(true);
    expect(JSON.stringify(r.body)).not.toContain(tag);
    expect(JSON.stringify(r.body)).not.toContain(home.email);
  }, 120_000);

  it('7. the other workspace is untouched, and a legal hold there refuses erasure with nothing deleted', async () => {
    expect(erasureScanned, 'the post-erasure scan never ran').toBe(true);
    const lost = evidence.other.filter((e) => !evidenceFound(afterErase, e, 'other')).map((e) => e.namespace);
    expect(lost, 'erasure crossed into the other workspace').toEqual([]);

    await setRetentionHold(other.tenantId, 'PRV-5 litigation hold');
    try {
      const refused = await otherAdmin.delete<{ error?: string; code?: string }>(subjectPath(other));
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(JSON.stringify(refused.body)).toContain('legal_hold');
      const held = scanDataDir(dataDir, markers).hits;
      expect(evidence.other.filter((e) => !evidenceFound(held, e, 'other')).map((e) => e.namespace), 'a refused erasure deleted data').toEqual([]);
      const exp = await otherAdmin.get<ExportBody>(subjectPath(other, '/export'));
      expect(exp.status, JSON.stringify(exp.body)).toBe(200);
      expect(exp.body!.failed).toBe(0);
      expect(exp.body!.rowCount).toBeGreaterThan(0);
    } finally {
      await clearRetentionHold(other.tenantId);
    }
  }, 120_000);

  it('7b. host-global operator records: exported and erased from a superadmin workspace only', async () => {
    // `host/operatorAttributionErasure.ts`: pack revocations, pack tombstones and the
    // site config belong to no workspace, and only a tenant listed in
    // OPENWOP_SUPERADMIN_TENANTS (read per call) erases or exports them.
    const sup: PrivacySubject = { ...superTenant, userId: home.userId, email: home.email, tag };
    const ctx: SeedContext = { subject: sup, role: 'home', canary: (ns) => canaryFor(tag, ns, 'home'), probe: (ns) => probeFor(probeSalt, ns, 'home'), admin: superAdmin };
    const prior = process.env.OPENWOP_SUPERADMIN_TENANTS;
    process.env.OPENWOP_SUPERADMIN_TENANTS = superTenant.tenantId;
    try {
      const ev: Evidence[] = [];
      for (const seed of SUPERADMIN_SEEDS) ev.push(...await seed.run(ctx));
      const seeded = scanDataDir(dataDir, markers).hits;
      expect(ev.filter((e) => !seeded.some((h) => inNamespace(h, e.namespace) && (e.kind === 'canary' ? h.text.includes(e.value) : h.markers.includes('userId') && h.text.includes(e.probe)))).map((e) => e.namespace), 'seed check').toEqual([]);
      const exp = await superAdmin.get<ExportBody>(subjectPath(sup, '/export'));
      expect(exp.status, JSON.stringify(exp.body)).toBe(200);
      expect(exp.body!.failed).toBe(0);
      const text = JSON.stringify(exp.body);
      expect(ev.filter((e) => !text.includes(e.kind === 'canary' ? e.value : e.probe)).map((e) => e.namespace), 'host-global evidence missing from the superadmin export').toEqual([]);
      const er = await superAdmin.delete<EraseBody>(subjectPath(sup));
      expect(er.status, JSON.stringify(er.body)).toBe(200);
      expect(er.body?.erasure.failed).toBe(0);
      const left = scanDataDir(dataDir, markers).hits.filter((h) => ev.some((e) => inNamespace(h, e.namespace)));
      expect(left.map(describeHit), 'a host-global record still names the subject').toEqual([]);
    } finally {
      if (prior === undefined) delete process.env.OPENWOP_SUPERADMIN_TENANTS; else process.env.OPENWOP_SUPERADMIN_TENANTS = prior;
    }
  }, 120_000);

  it('8. tenant-only canaries outlive the subject erasure by name, and the teardown removes them', async () => {
    const decl = catalogDecl();
    const tenantOnly = evidence.home.filter((e) => decl.get(e.namespace)?.erasure === 'tenant-only');
    expect(erasureScanned, 'the post-erasure scan never ran').toBe(true);
    expect(tenantOnly.filter((e) => !evidenceFound(afterErase, e, 'home')).map((e) => e.namespace), 'a tenant-only store lost its rows to a subject erasure').toEqual([]);
    await purgeTenantHostExt(home.tenantId);
    const after = scanDataDir(dataDir, markers).hits;
    expect(tenantOnly.filter((e) => evidenceFound(after, e, 'home')).map((e) => e.namespace), 'tenant-only rows survived teardown').toEqual([]);
  }, 120_000);

  it('9. D3 seed ratchet: every PII namespace is SEEDED, SEED_DEBT or SEED_EXEMPT, exactly once', () => {
    const decl = catalogDecl();
    const pii = [...decl].filter(([, d]) => d.pii.length > 0).map(([ns]) => ns).sort();
    expect(pii.length, 'the catalog read is real').toBeGreaterThan(300);
    const seeded = new Set([...PRIVACY_SEEDS, ...SUPERADMIN_SEEDS].flatMap((s) => s.covers));
    const debt = new Set(SEED_DEBT);
    const where = (ns: string): string[] => [
      ...(seeded.has(ns) ? ['SEEDED'] : []), ...(debt.has(ns) ? ['SEED_DEBT'] : []), ...(SEED_EXEMPT.has(ns) ? ['SEED_EXEMPT'] : []),
    ];
    expect(pii.filter((ns) => where(ns).length === 0), 'PII namespace(s) with no seed: add a seed in test/privacy-seeds/ (never a SEED_DEBT entry)').toEqual([]);
    expect(pii.filter((ns) => where(ns).length > 1).map((ns) => `${ns} (${where(ns).join(' + ')})`), 'now seeded: remove it from SEED_DEBT').toEqual([]);
    const piiSet = new Set(pii);
    const stale = [...seeded, ...debt, ...SEED_EXEMPT.keys()].filter((ns) => !piiSet.has(ns));
    expect(stale, 'a list or a seed names a namespace that is not a PII namespace in the catalog').toEqual([]);
    // Exact, not `<=`: seeding a namespace must lower the ceiling in the same change,
    // so the committed number is always the measured one.
    expect(SEED_DEBT.length, 'SEED_DEBT only shrinks: lower SEED_DEBT_CEILING when you seed one, never raise it').toBe(SEED_DEBT_CEILING);
    // Pinned by name: a new exemption is a reviewed change to this list, never a quiet add.
    expect([...SEED_EXEMPT.keys()].sort(), 'SEED_EXEMPT changed: an exemption needs review').toEqual([...SEED_EXEMPT_PINNED].sort());
    expect(new Set(SEED_DEBT).size).toBe(SEED_DEBT.length);
    for (const [ns, why] of SEED_EXEMPT) expect(why.length, ns).toBeGreaterThan(20);
  });

  it('10. under-declared: no namespace declared with `pii: []` held a marker after the seeds ran', () => {
    const decl = catalogDecl();
    const under = [...new Set(afterSeed.flatMap((h) => { const ns = nsOf(h); return ns && decl.get(ns)?.pii.length === 0 ? [ns] : []; }))].sort();
    expect(under, 'namespace(s) holding subject markers while declaring no PII field').toEqual([]);
  });
});
