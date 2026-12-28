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
  'campaign-connectors', 'campaign-intel', 'campaign-journeys', 'campaign-ops', 'campaign-playbooks',
  'campaign-studio', 'cdp', 'channel-ingress', 'chat-widget', 'cms', 'commerce-connect', 'conversation-tools',
  'creative-video', 'dashboard', 'discovery', 'documents', 'email', 'entities', 'intent-ledger', 'kb', 'marketplace',
  'media', 'notebooks', 'production', 'profiles', 'publishing', 'service-desk', 'sharing', 'social-publishing',
  'users', 'voice', 'whatsapp',
];
const EXPORT_DEBT_CEILING = 41; // 57 → 56: comments exported (ADR 1157 P1, issue 6184); 56 → 53: goals, prompts, proposals (ADR 1227 P5); 53 → 49: forms, recommendations, structured handoffs, team ledger (P5 batch two); 49 → 46: podcasts, CSM, scheduled chats (batch three); 46 → 43: environments, evals, manual tests (batch four); 43 → 41: consent, projects (batch five)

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

describe('ADR 1227 P5 — the batch-two exporters return the workspace\'s own rows, never another\'s', () => {
  it('forms, recommendations, structured handoffs and the team ledger: tenant A\'s export holds A\'s rows and none of B\'s', async () => {
    // Same namespaces, keys and tenant functions as the services, so these rows are what the exporters read.
    const forms = new DurableCollection<{ formId: string; tenantId: string }>('forms:def', (f) => f.formId, undefined, (f) => f.tenantId);
    const subs = new DurableCollection<{ submissionId: string; tenantId: string }>('forms:submission', (x) => x.submissionId, undefined, (x) => x.tenantId);
    const reco = new DurableCollection<{ placementId: string; tenantId: string }>('reco:placement', (p) => p.placementId, undefined, (p) => p.tenantId);
    const hand = new DurableCollection<{ key: string; tenantId: string }>('structured-handoffs:approval-handoffs', (h) => h.key, undefined, (h) => h.tenantId);
    const ledgers = new DurableCollection<{ tenantId: string; scope: { id: string } }>('team-ledger:ledgers', (l) => `${l.tenantId}:project:${l.scope.id}`, undefined, (l) => l.tenantId);
    const deltas = new DurableCollection<{ deltaId: string; tenantId: string }>('team-ledger:deltas', (d) => d.deltaId, undefined, (d) => d.tenantId);
    const sugg = new DurableCollection<{ suggestionId: string; tenantId: string }>('team-ledger:suggestions', (x) => x.suggestionId, undefined, (x) => x.tenantId);
    for (const t of ['exp2-a', 'exp2-b']) {
      await forms.put({ formId: `f-${t}`, tenantId: t });
      await subs.put({ submissionId: `s-${t}`, tenantId: t });
      await reco.put({ placementId: `r-${t}`, tenantId: t });
      await hand.put({ key: `h-${t}`, tenantId: t });
      await ledgers.put({ tenantId: t, scope: { id: `l-${t}` } });
      await deltas.put({ deltaId: `d-${t}`, tenantId: t });
      await sugg.put({ suggestionId: `g-${t}`, tenantId: t });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const f = await featureDataExporter('forms')!('exp2-a');
    const r = await featureDataExporter('recommendations')!('exp2-a');
    const h = await featureDataExporter('structured-handoffs')!('exp2-a');
    const l = await featureDataExporter('team-intent-ledger')!('exp2-a');
    expect(ids(f.forms, 'formId')).toEqual(['f-exp2-a']);
    expect(ids(f.submissions, 'submissionId')).toEqual(['s-exp2-a']);
    expect(ids(r.placements, 'placementId')).toEqual(['r-exp2-a']);
    expect(ids(h.approvalHandoffs, 'key')).toEqual(['h-exp2-a']);
    expect(ids(l.ledgers, 'tenantId')).toEqual(['exp2-a']);
    expect(ids(l.deltas, 'deltaId')).toEqual(['d-exp2-a']);
    expect(ids(l.suggestions, 'suggestionId')).toEqual(['g-exp2-a']);
    expect(JSON.stringify([f, r, h, l])).not.toContain('exp2-b');
  });
});

describe('ADR 1227 P5 — the batch-three exporters return the workspace\'s own rows, never another\'s', () => {
  it('podcasts, CSM and scheduled chats: tenant A\'s export holds A\'s rows and none of B\'s, even under a longer tenant id', async () => {
    // Same namespaces and keys as the services. `exp3-a:x` shares the `exp3-a:` key prefix,
    // so a prefix read without the row re-check would leak it into A's export.
    const shows = new DurableCollection<{ id: string; tenantId: string }>('podcasts:show', (r) => `${r.tenantId}:${r.id}`);
    const episodes = new DurableCollection<{ id: string; tenantId: string }>('podcast-episode', (r) => `${r.tenantId}:${r.id}`);
    const accounts = new DurableCollection<{ accountId: string; tenantId: string }>('csm:account', (a) => a.accountId, undefined, (a) => a.tenantId);
    const chats = new DurableCollection<{ chatId: string; tenantId: string; orgId: string }>('schedchat:config', (c) => `${c.tenantId}:${c.orgId}:${c.chatId}`);
    for (const t of ['exp3-a', 'exp3-b', 'exp3-a:x']) {
      await shows.put({ id: `show-${t}`, tenantId: t });
      await episodes.put({ id: `ep-${t}`, tenantId: t });
      await accounts.put({ accountId: `acct-${t}`, tenantId: t });
      await chats.put({ chatId: `chat-${t}`, tenantId: t, orgId: 'o' });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const p = await featureDataExporter('podcasts')!('exp3-a');
    const c = await featureDataExporter('csm')!('exp3-a');
    const s = await featureDataExporter('scheduled-agent-chats')!('exp3-a');
    expect(ids(p.shows, 'id')).toEqual(['show-exp3-a']);
    expect(ids(p.episodes, 'id')).toEqual(['ep-exp3-a']);
    expect(ids(c.accounts, 'accountId')).toEqual(['acct-exp3-a']);
    expect(ids(s.scheduledChats, 'chatId')).toEqual(['chat-exp3-a']);
    expect(JSON.stringify([p, c, s])).not.toMatch(/exp3-b|exp3-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-four exporters return the workspace\'s own rows, never another\'s', () => {
  it('environments, evals and manual tests: tenant A\'s export holds A\'s rows and none of B\'s', async () => {
    // Same namespaces, ids and tenant keys as the services.
    const envs = new DurableCollection<{ environmentId: string; tenantId: string }>('env:environment', (e) => e.environmentId, undefined, (e) => e.tenantId);
    const snaps = new DurableCollection<{ snapshotId: string; tenantId: string }>('env:snapshot', (x) => x.snapshotId, undefined, (x) => x.tenantId);
    const promos = new DurableCollection<{ promotionId: string; tenantId: string }>('env:promotion', (x) => x.promotionId, undefined, (x) => x.tenantId);
    const settings = new DurableCollection<{ tenantId: string }>('env:settings', (x) => x.tenantId, undefined, (x) => x.tenantId);
    const arena = new DurableCollection<{ matchId: string; tenantId: string }>('evals:arena-match', (m) => m.matchId, undefined, (m) => m.tenantId);
    const runs = new DurableCollection<{ runId: string; tenantId: string }>('manual-tests:run', (r) => r.runId, undefined, (r) => r.tenantId);
    for (const t of ['exp4-a', 'exp4-b']) {
      await envs.put({ environmentId: `${t}:dev`, tenantId: t });
      await snaps.put({ snapshotId: `snap-${t}`, tenantId: t });
      await promos.put({ promotionId: `promo-${t}`, tenantId: t });
      await settings.put({ tenantId: t });
      await arena.put({ matchId: `match-${t}`, tenantId: t });
      await runs.put({ runId: `run-${t}`, tenantId: t });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const e = await featureDataExporter('environments')!('exp4-a');
    const v = await featureDataExporter('evals')!('exp4-a');
    const m = await featureDataExporter('manual-tests')!('exp4-a');
    expect(ids(e.environments, 'environmentId')).toEqual(['exp4-a:dev']);
    expect(ids(e.snapshots, 'snapshotId')).toEqual(['snap-exp4-a']);
    expect(ids(e.promotions, 'promotionId')).toEqual(['promo-exp4-a']);
    expect(ids(e.settings, 'tenantId')).toEqual(['exp4-a']);
    expect(ids(v.arenaMatches, 'matchId')).toEqual(['match-exp4-a']);
    expect(ids(m.runs, 'runId')).toEqual(['run-exp4-a']);
    expect(JSON.stringify([e, v, m])).not.toMatch(/exp4-b/);
  });
});

describe('ADR 1227 P5 — the batch-five exporters return the workspace\'s own rows, never another\'s', () => {
  it('consent and projects: tenant A\'s export holds A\'s rows and none of B\'s, even under a longer tenant id', async () => {
    // Same namespaces and keys as the services. `exp5-a:x` shares the `exp5-a:` key
    // prefix of the consent records, so a prefix read without the re-check would leak it.
    const records = new DurableCollection<{ tenantId: string; subjectKey: string }>('consent:record', (r) => `${r.tenantId}:${r.subjectKey}`);
    const policies = new DurableCollection<{ tenantId: string }>('consent:policy', (p) => p.tenantId);
    const grants = new DurableCollection<{ id: string; tenantId: string }>('consent:client-channel', (r) => r.id, undefined, (r) => r.tenantId);
    const optOuts = new DurableCollection<{ id: string; tenantId: string }>('consent:topic-optout', (r) => r.id, undefined, (r) => r.tenantId);
    const projects = new DurableCollection<{ id: string; tenantId: string }>('projects:project', (p) => p.id, undefined, (p) => p.tenantId);
    const thread = new DurableCollection<{ entryId: string; tenantId: string }>('projects:client-thread', (e) => e.entryId, undefined, (e) => e.tenantId);
    const proposals = new DurableCollection<{ key: string; tenantId: string }>('projects:memory-proposal', (r) => r.key, undefined, (r) => r.tenantId);
    for (const t of ['exp5-a', 'exp5-b', 'exp5-a:x']) {
      await records.put({ tenantId: t, subjectKey: `subj-${t}` });
      await policies.put({ tenantId: t });
      await grants.put({ id: `grant-${t}`, tenantId: t });
      await optOuts.put({ id: `opt-${t}`, tenantId: t });
      await projects.put({ id: `proj-${t}`, tenantId: t });
      await thread.put({ entryId: `entry-${t}`, tenantId: t });
      await proposals.put({ key: `prop-${t}`, tenantId: t });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const c = await featureDataExporter('consent')!('exp5-a');
    const p = await featureDataExporter('projects')!('exp5-a');
    expect(ids(c.records, 'subjectKey')).toEqual(['subj-exp5-a']);
    expect(ids(c.policy, 'tenantId')).toEqual(['exp5-a']);
    expect(ids(c.clientChannelGrants, 'id')).toEqual(['grant-exp5-a']);
    expect(ids(c.topicOptOuts, 'id')).toEqual(['opt-exp5-a']);
    expect(ids(p.projects, 'id')).toEqual(['proj-exp5-a']);
    expect(ids(p.clientThread, 'entryId')).toEqual(['entry-exp5-a']);
    expect(ids(p.memoryProposals, 'key')).toEqual(['prop-exp5-a']);
    expect(JSON.stringify([c, p])).not.toMatch(/exp5-b|exp5-a:x/);
  });
});
