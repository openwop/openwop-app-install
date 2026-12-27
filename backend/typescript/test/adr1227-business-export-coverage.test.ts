/**
 * ADR 1227 D5 / P4 (PRV-7) — the business-export coverage ratchet.
 *
 * "Every feature with business rows" is defined from the catalog: an owner other
 * than `host` that owns at least one declared collection whose `tenantKey` is not
 * `host-global` and whose retention is not `scratch`. On a booted app, each such
 * owner is in exactly one of:
 *  - EXPORTED: a `FeatureDataExporter` (either form) is registered for it, read
 *    from `exportableFeatureIds()` through `EXPORTER_ALIASES` where the exporter
 *    id is not the owner;
 *  - EXPORT_DEBT: committed, SHRINK-ONLY (the ceiling; and a listed owner that
 *    is now exported is in two sets, which fails);
 *  - NO_BUSINESS_ROWS: the owner holds only settings, caches, credentials or
 *    operational state, with the reason.
 *
 * Red when: a new owner with business rows appears in none of them (a new
 * feature's data cannot be handed back to a workspace); a registered exporter
 * disappears (its owner falls into none); EXPORT_DEBT grows, or keeps an owner
 * that is now exported or no longer exists; an exporter id maps to no owner.
 *
 * Completeness inside an EXPORTED owner (a canary per namespace through the door)
 * is P5, not this file.
 */
// proofline-kit: feature data exporters (exportableFeatureIds, ADR 1227 D5) are not in the host manifest; dsar.exporters holds only subject exporters. Moving this rule to the kit needs that manifest section first.
import { beforeAll, describe, expect, it } from 'vitest';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
import { exportableFeatureIds, featureDataExporter } from '../src/host/featureDataExport.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';

/** Exporter id → catalog owner, where they differ. `twin-recall` exports the
 *  host-owned twin grants (`twin-grant`), and `host` is outside D5.
 *  NOTE 2026-12-10 (P4): the ADR expected a `twin` owner; the catalog has none. */
const EXPORTER_ALIASES: ReadonlyMap<string, string> = new Map([
  ['twin-recall', 'host'],
]);

/** Owners with business rows and no business exporter yet. SHRINK-ONLY:
 *  measured 2026-12-10 when P4 landed (92 owners with business rows, 16 exported,
 *  19 with none). P5 empties it by batch. */
const EXPORT_DEBT: readonly string[] = [
  'agent-author', 'agent-deployments', 'ambient-work-graph', 'analytics', 'assistant', 'bi', 'billing', 'brand', 'cad',
  'campaign-connectors', 'campaign-intel', 'campaign-journeys', 'campaign-ops', 'campaign-playbooks', 'campaign-studio',
  'cdp', 'channel-ingress', 'chat-widget', 'cms', 'commerce-connect', 'consent', 'conversation-tools',
  'creative-video', 'csm', 'dashboard', 'discovery', 'documents', 'email', 'entities', 'environments', 'evals', 'forms',
  'intent-ledger', 'kb', 'manual-tests', 'marketplace', 'media', 'notebooks', 'podcasts', 'production',
  'profiles', 'projects', 'publishing', 'recommendations', 'scheduled-agent-chats',
  'service-desk', 'sharing', 'social-publishing', 'structured-handoffs', 'team-intent-ledger', 'users', 'voice',
  'whatsapp',
];
const EXPORT_DEBT_CEILING = 53; // 57 → 56: comments exported (ADR 1157 P1, issue 6184); 56 → 53: goals, prompts, proposals (ADR 1227 P5)

/** Owners whose non-scratch, tenant-keyed rows are settings, caches, credentials
 *  or operational state: nothing a workspace needs handed back to leave. */
const NO_BUSINESS_ROWS: ReadonlyMap<string, string> = new Map([
  ['capability-firewall', 'settings: the workspace\'s tool-firewall rules (capability-firewall:rules)'],
  ['claude-code', 'operational state: paired devices, presence, and short-lived task and terminal rows'],
  ['computer-use', 'operational state: browser presence, a spend budget counter and short-lived sessions'],
  ['connections', 'credentials: connection configs and their secret tombstones; the export must never hand out credentials'],
  ['destination-sync', 'operational state: destination sync cursors, warehouse-load approvals and run records (ADR 1268: counts, status and codes, 90-day retention)'],
  ['developer-keys', 'credentials: API key records, their hash index and key policy; never exported'],
  ['insights-suite', 'settings: one insights configuration row'],
  ['knowledge-sync', 'operational state: per-file sync state and the source configuration'],
  ['memory-auto-extract', 'settings: the memory auto-extract grant switch'],
  ['model-router', 'settings: the model router configuration'],
  ['navigation-settings', 'settings: the navigation configuration'],
  ['notifications', 'settings: notification preferences'],
  ['operations', 'operational state: a marker that a workspace\'s admins were told once about webhooks with no recorded registrant (ADR 0755)'],
  ['orgs', 'operational state: pending invitations and their hash index, both operational retention'],
  ['portability', 'operational state: import de-duplication claims'],
  ['sales-maps', 'cache: geocode results (operational retention)'],
  ['settings', 'settings and counters: user preferences and BYOK usage counters'],
  ['tutorials', 'operational state: per-person tutorial progress'],
  ['usage-analytics', 'derived aggregates: usage roll-ups recomputed from other stores'],
  ['walkthroughs', 'operational state: per-person walkthrough progress'],
]);

/** The NO_BUSINESS_ROWS owners as reviewed (19, 2026-12-10; `operations` added 2026-12-23). Both lists change together. */
const NO_BUSINESS_ROWS_PINNED: readonly string[] = [
  'capability-firewall', 'claude-code', 'computer-use', 'connections', 'destination-sync', 'developer-keys', 'insights-suite',
  'knowledge-sync', 'memory-auto-extract', 'model-router', 'navigation-settings', 'notifications', 'operations', 'orgs', 'portability',
  'sales-maps', 'settings', 'tutorials', 'usage-analytics', 'walkthroughs',
];

describe('ADR 1227 D5 — every owner with business rows has a business exporter, is debt, or holds none', () => {
  let owners: string[] = [];
  let exported = new Set<string>();
  let exporterIds: string[] = [];

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    const { createApp } = await import('../src/index.js');
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    const biz = new Set<string>();
    for (const e of buildDataCatalog().entries) {
      const d = e.declaration;
      if (!d || d.owner === 'host') continue;
      if (d.tenantKey === 'host-global' || d.retention.kind === 'scratch') continue;
      biz.add(d.owner);
    }
    owners = [...biz].sort();
    exporterIds = exportableFeatureIds();
    exported = new Set(exporterIds.map((id) => EXPORTER_ALIASES.get(id) ?? id));
  }, 300_000);

  it('reads a real population', () => {
    expect(owners.length).toBeGreaterThan(80);
    expect(exporterIds.length).toBeGreaterThanOrEqual(17);
    expect(exported.has('crm')).toBe(true);
  });

  it('every exporter id is a catalog owner, or is aliased to one', () => {
    const allOwners = new Set(buildDataCatalog().entries.flatMap((e) => (e.declaration ? [e.declaration.owner] : [])));
    expect(exporterIds.filter((id) => !allOwners.has(EXPORTER_ALIASES.get(id) ?? id)), 'add the exporter id to EXPORTER_ALIASES').toEqual([]);
    expect([...EXPORTER_ALIASES.keys()].filter((id) => !exporterIds.includes(id)), 'an alias names no registered exporter').toEqual([]);
  });

  it('every owner with business rows is EXPORTED, EXPORT_DEBT or NO_BUSINESS_ROWS, exactly once', () => {
    const debt = new Set(EXPORT_DEBT);
    const where = (o: string): string[] => [
      ...(exported.has(o) ? ['EXPORTED'] : []), ...(debt.has(o) ? ['EXPORT_DEBT'] : []), ...(NO_BUSINESS_ROWS.has(o) ? ['NO_BUSINESS_ROWS'] : []),
    ];
    expect(owners.filter((o) => where(o).length === 0), 'owner(s) with business rows and no business exporter: register one (registerFeatureDataExporter), never add to EXPORT_DEBT').toEqual([]);
    expect(owners.filter((o) => where(o).length > 1).map((o) => `${o} (${where(o).join(' + ')})`), 'now exported: remove it from EXPORT_DEBT').toEqual([]);
    const ownerSet = new Set(owners);
    expect([...debt, ...NO_BUSINESS_ROWS.keys()].filter((o) => !ownerSet.has(o)), 'a list names an owner with no business rows in the catalog').toEqual([]);
  });

  it('EXPORT_DEBT only shrinks', () => {
    expect(new Set(EXPORT_DEBT).size).toBe(EXPORT_DEBT.length);
    // Exact, not `<=`: exporting an owner must lower the ceiling in the same change.
    expect(EXPORT_DEBT.length, 'lower EXPORT_DEBT_CEILING when an owner is exported, never raise it').toBe(EXPORT_DEBT_CEILING);
    // Pinned by name: a new NO_BUSINESS_ROWS entry is a reviewed change, never a quiet add.
    expect([...NO_BUSINESS_ROWS.keys()].sort(), 'NO_BUSINESS_ROWS changed: an entry needs review').toEqual([...NO_BUSINESS_ROWS_PINNED].sort());
    for (const [o, why] of NO_BUSINESS_ROWS) expect(why.length, o).toBeGreaterThan(20);
  });
});

describe('ADR 1227 P5 — the batch-one exporters return the workspace\'s own rows, never another\'s', () => {
  it('goals, prompts and proposals: tenant A\'s export holds A\'s rows and none of B\'s', async () => {
    // Same namespaces and keys as the services, so these rows are what the exporters read.
    const goals = new DurableCollection<{ id: string; owner: { tenant: string } }>('goals', (g) => `${g.owner.tenant}::${g.id}`, undefined, (g) => g.owner.tenant);
    const entries = new DurableCollection<{ tenantId: string; orgId: string; entryId: string }>('prompts:entry', (e) => `${e.tenantId}:${e.orgId}:${e.entryId}`, undefined, (e) => e.tenantId);
    const proposals = new DurableCollection<{ id: string; owner: { tenant: string } }>('proposals', (p) => `${p.owner.tenant}::${p.id}`, undefined, (p) => p.owner.tenant);
    for (const t of ['exp-a', 'exp-b']) {
      await goals.put({ id: `g-${t}`, owner: { tenant: t } });
      await entries.put({ tenantId: t, orgId: 'o', entryId: `e-${t}` });
      await proposals.put({ id: `p-${t}`, owner: { tenant: t } });
    }
    const a = {
      goals: await featureDataExporter('goals')!('exp-a'),
      prompts: await featureDataExporter('prompts')!('exp-a'),
      proposals: await featureDataExporter('proposals')!('exp-a'),
    };
    expect(a.goals.goals!.map((g) => (g as { id: string }).id)).toEqual(['g-exp-a']);
    expect(a.prompts.entries!.map((e) => (e as { entryId: string }).entryId)).toEqual(['e-exp-a']);
    expect(a.proposals.proposals!.map((p) => (p as { id: string }).id)).toEqual(['p-exp-a']);
    expect(JSON.stringify(a)).not.toContain('exp-b');
  });
});
