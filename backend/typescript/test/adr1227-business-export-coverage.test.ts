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
import { exportableFeatureIds, featureDataExporter, featureDataPagedExporter } from '../src/host/featureDataExport.js';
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
];
const EXPORT_DEBT_CEILING = 0; // 57 → 56: comments exported (ADR 1157 P1, issue 6184); 56 → 53: goals, prompts, proposals (ADR 1227 P5); 53 → 49: forms, recommendations, structured handoffs, team ledger (P5 batch two); 49 → 46: podcasts, CSM, scheduled chats (batch three); 46 → 43: environments, evals, manual tests (batch four); 43 → 41: consent, projects (batch five); 41 → 38: chat widget, notebooks, WhatsApp (batch six); 38 → 35: CAD, discovery exported, dashboard reclassified as per-person settings (batch seven); 35 → 34: brand (batch eight); 34 → 32: sharing exported, voice reclassified as operational state and settings (batch nine); 32 → 31: social publishing (batch ten); 31 → 29: intent ledger exported, service desk reclassified (its tickets are entity-kernel rows) (batch eleven); 29 → 28: agent deployments (batch twelve); 28 → 25: conversation-tool approvals exported, Agent Author drafts and work-graph suggestions reclassified as per-person rows (batch thirteen); 25 → 24: assistant (batch fourteen); 24 → 23: production (batch fifteen); 23 → 22: creative video (batch sixteen); 22 → 21: channel ingress (batch seventeen); 21 → 19: campaign journeys, campaign studio (batch eighteen); 19 → 18: campaign playbooks (batch nineteen); 18 → 17: campaign intel (batch twenty); 17 → 16: campaign connectors (batch twenty-one); 16 → 0: analytics, bi, billing, campaign-ops, cdp, cms, commerce-connect, documents, email, entities, kb, marketplace, media, profiles, publishing, users (batch twenty-two; the list is empty)

/** Owners whose non-scratch, tenant-keyed rows are settings, caches, credentials
 *  or operational state: nothing a workspace needs handed back to leave. */
const NO_BUSINESS_ROWS: ReadonlyMap<string, string> = new Map([
  ['agent-author', 'per-person rows: one person\'s stashed Agent Author draft, keyed by tenant and user; it goes back to that person through the subject export, never to the workspace'],
  ['ambient-work-graph', 'per-person rows: one person\'s work-graph pause (or erasure tombstone) and the workflow suggestions mined from their own runs, keyed by their owner principal; they go back to that person through the subject export'],
  ['capability-firewall', 'settings: the workspace\'s tool-firewall rules (capability-firewall:rules)'],
  ['claude-code', 'operational state: paired devices, presence, and short-lived task and terminal rows'],
  ['computer-use', 'operational state: browser presence, a spend budget counter and short-lived sessions'],
  ['connections', 'credentials: connection configs and their secret tombstones; the export must never hand out credentials'],
  ['dashboard', 'per-person settings and a personal note (layout, briefing choice, note text, each keyed by one person); they go back to that person through the subject export, never to the workspace'],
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
  ['service-desk', 'operational state and settings: reply delivery state, SLA timers, the intake config and the widget intake key; the tickets themselves are entity-kernel rows, owned and exported by `entities`'],
  ['settings', 'settings and counters: user preferences and BYOK usage counters'],
  ['tutorials', 'operational state: per-person tutorial progress'],
  ['usage-analytics', 'derived aggregates: usage roll-ups recomputed from other stores'],
  ['voice', 'operational state and settings: live call sessions (stream handle, status, turn count; the words live in the chat conversation, which chat exports), hour-long realtime session bindings, and one realtime config row holding a credential reference'],
  ['walkthroughs', 'operational state: per-person walkthrough progress'],
]);

/** The NO_BUSINESS_ROWS owners as reviewed (19, 2026-12-10; `operations` added 2026-12-23). Both lists change together. */
const NO_BUSINESS_ROWS_PINNED: readonly string[] = [
  'agent-author', 'ambient-work-graph', 'capability-firewall', 'claude-code', 'computer-use', 'connections', 'dashboard', 'destination-sync', 'developer-keys', 'insights-suite',
  'knowledge-sync', 'memory-auto-extract', 'model-router', 'navigation-settings', 'notifications', 'operations', 'orgs', 'portability',
  'sales-maps', 'service-desk', 'settings', 'tutorials', 'usage-analytics', 'voice', 'walkthroughs',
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

describe('ADR 1227 P5 — the batch-six exporters return the workspace\'s own rows, never another\'s', () => {
  it('chat widget, notebooks and WhatsApp: tenant A\'s export holds A\'s rows and none of B\'s, and no embed token', async () => {
    // Same namespaces and keys as the services. `exp6-a:x` shares the `exp6-a:` key
    // prefix of the id-prefix stores, so a prefix read without the re-check would leak it.
    const widgets = new DurableCollection<{ tenantId: string; orgId: string; widgetId: string; token: string }>('chatwidget:config', (w) => `${w.tenantId}:${w.orgId}:${w.widgetId}`);
    const threads = new DurableCollection<{ tenantId: string; orgId: string; widgetId: string; threadId: string }>('chatwidget:thread', (t) => `${t.tenantId}:${t.orgId}:${t.widgetId}:${t.threadId}`);
    const levels = new DurableCollection<{ tenantId: string; notebookId: string; sourceId: string }>('notebook-source-level', (r) => `${r.tenantId}:${r.notebookId}:${r.sourceId}`);
    const summaries = new DurableCollection<{ tenantId: string; notebookId: string; sourceId: string }>('notebook-source-summary', (r) => `${r.tenantId}:${r.notebookId}:${r.sourceId}`);
    const convs = new DurableCollection<{ id: string; tenantId: string }>('whatsapp:conversation', (c) => c.id, undefined, (c) => c.tenantId);
    const attest = new DurableCollection<{ tenantId: string; attestedBy: string }>('whatsapp:attestation', (a) => a.tenantId, undefined, (a) => a.tenantId);
    for (const t of ['exp6-a', 'exp6-b', 'exp6-a:x']) {
      await widgets.put({ tenantId: t, orgId: 'o', widgetId: `w-${t}`, token: `tok-secret-${t}` });
      await threads.put({ tenantId: t, orgId: 'o', widgetId: 'w', threadId: `th-${t}` });
      await levels.put({ tenantId: t, notebookId: 'nb', sourceId: `lvl-${t}` });
      await summaries.put({ tenantId: t, notebookId: 'nb', sourceId: `sum-${t}` });
      await convs.put({ id: `${t}:conn:+1555`, tenantId: t });
      await attest.put({ tenantId: t, attestedBy: `admin-${t}` });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const cw = await featureDataExporter('chat-widget')!('exp6-a');
    const nb = await featureDataExporter('notebooks')!('exp6-a');
    const wa = await featureDataExporter('whatsapp')!('exp6-a');
    expect(ids(cw.widgets, 'widgetId')).toEqual(['w-exp6-a']);
    expect(ids(cw.visitorThreads, 'threadId')).toEqual(['th-exp6-a']);
    expect(ids(nb.sourceLevels, 'sourceId')).toEqual(['lvl-exp6-a']);
    expect(ids(nb.sourceSummaries, 'sourceId')).toEqual(['sum-exp6-a']);
    expect(ids(wa.conversations, 'id')).toEqual(['exp6-a:conn:+1555']);
    expect(ids(wa.attestation, 'attestedBy')).toEqual(['admin-exp6-a']);
    expect(JSON.stringify([cw, nb, wa])).not.toMatch(/exp6-b|exp6-a:x|tok-secret/);
  });
});

describe('ADR 1227 P5 — the batch-seven exporters return the workspace\'s own rows, never another\'s', () => {
  it('discovery and CAD: tenant A\'s export holds A\'s rows and none of B\'s, and no mesh serve token', async () => {
    // Same namespaces and keys as the services. The stores are tenant-indexed;
    // `exp7-a:x` checks the per-row tenant re-check as in batch six.
    const cols = new DurableCollection<{ collectionId: string; tenantId: string }>('discovery:collection', (c) => c.collectionId, undefined, (c) => c.tenantId);
    const rules = new DurableCollection<{ ruleId: string; tenantId: string }>('discovery:merch-rule', (r) => r.ruleId, undefined, (r) => r.tenantId);
    const meshes = new DurableCollection<{ meshId: string; tenantId: string; serveToken: string }>('cad:mesh', (m) => m.meshId, undefined, (m) => m.tenantId);
    for (const t of ['exp7-a', 'exp7-b', 'exp7-a:x']) {
      await cols.put({ collectionId: `col-${t}`, tenantId: t });
      await rules.put({ ruleId: `rule-${t}`, tenantId: t });
      await meshes.put({ meshId: `${t}:sha`, tenantId: t, serveToken: `tok-secret-${t}` });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const dc = await featureDataExporter('discovery')!('exp7-a');
    const cad = await featureDataExporter('cad')!('exp7-a');
    expect(ids(dc.collections, 'collectionId')).toEqual(['col-exp7-a']);
    expect(ids(dc.merchRules, 'ruleId')).toEqual(['rule-exp7-a']);
    expect(ids(cad.meshes, 'meshId')).toEqual(['exp7-a:sha']);
    expect(JSON.stringify([dc, cad])).not.toMatch(/exp7-b|exp7-a:x|tok-secret/);
  });
});

describe('ADR 1227 P5 — the batch-eight brand exporter returns the workspace\'s own rows, never another\'s', () => {
  it('brand: tenant A\'s export holds A\'s brands, history, proposals, fonts and identity, none of B\'s', async () => {
    // Same namespaces and key shapes as the brand stores; `exp8-a:x` is a longer tenant
    // id that shares the key prefix, so it checks the per-row tenant re-check.
    const brands = new DurableCollection<{ id: string; tenantId: string }>('brand:brand', (b) => `${b.tenantId}::${b.id}`);
    const audit = new DurableCollection<{ auditId: string; brandId: string; tenantId: string }>('brand:audit', (r) => `${r.tenantId}:${r.brandId}:${r.auditId}`);
    const fonts = new DurableCollection<{ brandId: string; role: string; tenantId: string }>('brand:font', (f) => `${f.tenantId}:${f.brandId}:${f.role}`);
    // Rule proposals carry a declared schema (ADR 1182 P5), so the seed is a whole row.
    const props = new DurableCollection<Record<string, unknown> & { id: string; brandId: string; tenantId: string }>('brand:rule-proposal', (p) => `${p.tenantId}::${p.brandId}::${p.id}`);
    const ptrs = new DurableCollection<{ tenantId: string; brandId: string }>('brand:workspace-identity', (p) => p.tenantId);
    for (const t of ['exp8-a', 'exp8-b', 'exp8-a:x']) {
      await brands.put({ id: `br-${t}`, tenantId: t });
      await audit.put({ auditId: `au-${t}`, brandId: `br-${t}`, tenantId: t });
      await fonts.put({ brandId: `br-${t}`, role: 'sans', tenantId: t });
      await props.put({
        id: `pr-${t}`, tenantId: t, orgId: 'org-1', brandId: `br-${t}`, importId: 'imp-1', field: 'voiceProfile.voice',
        value: 'v', quote: 'q', source: { kind: 'file', name: 'guide.pdf' }, status: 'pending', createdBy: 'u-1', createdAt: '2026-12-28T00:00:00.000Z',
      });
      await ptrs.put({ tenantId: t, brandId: `br-${t}` });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const out = await featureDataExporter('brand')!('exp8-a');
    expect({
      brands: ids(out.brands, 'id'),
      brandAudit: ids(out.brandAudit, 'auditId'),
      ruleProposals: ids(out.ruleProposals, 'id'),
      fonts: ids(out.fonts, 'brandId'),
      workspaceIdentity: ids(out.workspaceIdentity, 'brandId'),
    }).toEqual({
      brands: ['br-exp8-a'],
      brandAudit: ['au-exp8-a'],
      ruleProposals: ['pr-exp8-a'],
      fonts: ['br-exp8-a'],
      workspaceIdentity: ['br-exp8-a'],
    });
    expect(JSON.stringify(out)).not.toMatch(/exp8-b|exp8-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-nine sharing exporter returns the workspace\'s own links, never another\'s', () => {
  it('sharing: tenant A\'s export holds A\'s links with their frame views, and no token digest or recipient', async () => {
    // Same namespaces and keys as sharingService. Both stores are tenant-indexed;
    // `exp9-a:x` checks the per-row tenant re-check.
    const links = new DurableCollection<Record<string, unknown> & { tokenHash: string; tenantId: string }>('sharing:link', (l) => l.tokenHash, undefined, (l) => l.tenantId);
    const views = new DurableCollection<{ tokenHash: string; tenantId: string; frame: number; count: number }>('sharing:frameview', (v) => `${v.tokenHash}:${v.frame}`, undefined, (v) => v.tenantId);
    for (const t of ['exp9-a', 'exp9-b', 'exp9-a:x']) {
      const tokenHash = `digest-${t}`;
      await links.put({
        tokenHash, tenantId: t, orgId: 'org-1', resourceType: 'canvas', resourceId: `res-${t}`, createdBy: 'u-1',
        createdAt: '2026-12-28T00:00:00.000Z', revoked: false, recipient: { kind: 'email', email: `someone-${t}@example.com` }, recipientEmailHash: `rh-${t}`,
      });
      await views.put({ tokenHash, tenantId: t, frame: 1, count: 3 });
      await views.put({ tokenHash, tenantId: t, frame: 0, count: 5 });
    }
    const out = await featureDataExporter('sharing')!('exp9-a');
    expect(out.links).toEqual([expect.objectContaining({ resourceId: 'res-exp9-a', frameViews: [{ frame: 0, count: 5 }, { frame: 1, count: 3 }] })]);
    expect(JSON.stringify(out)).not.toMatch(/exp9-b|exp9-a:x|digest-|someone-|rh-|tokenHash|recipient/);
  });
});

describe('ADR 1227 P5 — the batch-ten social-publishing exporter returns the workspace\'s own posts, never another\'s', () => {
  it('social-publishing: tenant A\'s export holds A\'s posts across its orgs, none of B\'s', async () => {
    // Same namespace and key as postService; `exp10-a:x` shares the key prefix.
    const posts = new DurableCollection<{ postId: string; orgId: string; tenantId: string }>('social:post', (p) => `${p.tenantId}::${p.orgId}::${p.postId}`, undefined, (p) => p.tenantId);
    for (const t of ['exp10-a', 'exp10-b', 'exp10-a:x']) {
      await posts.put({ postId: `po-${t}-1`, orgId: 'org-1', tenantId: t });
      await posts.put({ postId: `po-${t}-2`, orgId: 'org-2', tenantId: t });
    }
    const out = await featureDataExporter('social-publishing')!('exp10-a');
    expect((out.posts ?? []).map((p) => (p as { postId: string }).postId).sort()).toEqual(['po-exp10-a-1', 'po-exp10-a-2']);
    expect(JSON.stringify(out)).not.toMatch(/exp10-b|exp10-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-eleven intent-ledger exporter returns the workspace\'s own ledgers, never another\'s', () => {
  it('intent-ledger: tenant A\'s export holds A\'s mission ledgers, none of B\'s', async () => {
    // Same namespace and key as intentLedger/store; `exp11-a:x` shares the key prefix.
    const ledgers = new DurableCollection<{ conversationId: string; tenantId: string }>('intent-ledger:ledgers', (l) => `${l.tenantId}:${l.conversationId}`);
    for (const t of ['exp11-a', 'exp11-b', 'exp11-a:x']) await ledgers.put({ conversationId: `conv-${t}`, tenantId: t });
    const out = await featureDataExporter('intent-ledger')!('exp11-a');
    expect((out.ledgers ?? []).map((l) => (l as { conversationId: string }).conversationId)).toEqual(['conv-exp11-a']);
    expect(JSON.stringify(out)).not.toMatch(/exp11-b|exp11-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-twelve agent-deployments exporter returns the workspace\'s own records, never another\'s', () => {
  it('agent-deployments: tenant A\'s export holds A\'s deployment records and policies, none of B\'s', async () => {
    // Same namespaces and keys as service.ts and policy.ts; `exp12-a:x` shares the key prefix.
    const deps = new DurableCollection<{ tenant: string; agentId: string; version: string }>('agent-deployments', (r) => `${r.tenant}::${r.agentId}::${r.version}`, undefined, (r) => r.tenant);
    const pols = new DurableCollection<{ tenant: string; agentId: string }>('agent-deployment-policies', (p) => `${p.tenant}::${p.agentId}`, undefined, (p) => p.tenant);
    for (const t of ['exp12-a', 'exp12-b', 'exp12-a:x']) {
      await deps.put({ tenant: t, agentId: `ag-${t}`, version: '1.0.0' });
      await pols.put({ tenant: t, agentId: `ag-${t}` });
    }
    const out = await featureDataExporter('agent-deployments')!('exp12-a');
    const agents = (rows: readonly unknown[] | undefined): unknown[] => (rows ?? []).map((r) => (r as { agentId: string }).agentId);
    expect({ deployments: agents(out.deployments), policies: agents(out.policies) }).toEqual({ deployments: ['ag-exp12-a'], policies: ['ag-exp12-a'] });
    expect(JSON.stringify(out)).not.toMatch(/exp12-b|exp12-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-thirteen conversation-tools exporter returns the workspace\'s own approvals, never another\'s', () => {
  it('conversation-tools: tenant A\'s export holds A\'s tool approvals without the sealed input or the digests, none of B\'s', async () => {
    // Same namespace and key as approvalLedger; `exp13-a:x` shares the key prefix.
    const ledger = new DurableCollection<{ tenantId: string; conversationId: string; toolName: string; sealedInput?: string; inputDigest?: string; askedTurnDigest?: string }>('conversation-tools:approval', (r) => `${r.tenantId}:${r.conversationId}:${r.toolName}`);
    for (const t of ['exp13-a', 'exp13-b', 'exp13-a:x']) await ledger.put({ tenantId: t, conversationId: `conv-${t}`, toolName: 'web.fetch', sealedInput: `sealed-${t}`, inputDigest: `digest-in-${t}`, askedTurnDigest: `digest-turn-${t}` });
    const out = await featureDataExporter('conversation-tools')!('exp13-a');
    expect((out.approvals ?? []).map((r) => (r as { conversationId: string }).conversationId)).toEqual(['conv-exp13-a']);
    expect(JSON.stringify(out)).not.toMatch(/exp13-b|exp13-a:x|sealed|[dD]igest/);
  });
});

describe('ADR 1227 P5 — the batch-fourteen assistant exporter returns the workspace\'s own rows, never another\'s', () => {
  it('assistant: tenant A\'s export holds A\'s commitments, decisions, meetings and stakeholders, none of B\'s', async () => {
    // Same namespaces, keys and tenant functions as assistantService; `exp14-a:x` checks the per-row tenant re-check.
    const mk = <T extends { tenantId: string }>(ns: string, key: (r: T) => string) => new DurableCollection<T>(ns, key, undefined, (r) => r.tenantId);
    const com = mk<{ commitmentId: string; tenantId: string }>('assistant:commitment', (c) => c.commitmentId);
    const dec = mk<{ decisionId: string; tenantId: string }>('assistant:decision', (d) => d.decisionId);
    const mtg = mk<{ meetingId: string; tenantId: string }>('assistant:meeting', (m) => m.meetingId);
    const stk = mk<{ stakeholderId: string; tenantId: string }>('assistant:stakeholder', (s) => s.stakeholderId);
    for (const t of ['exp14-a', 'exp14-b', 'exp14-a:x']) {
      await com.put({ commitmentId: `c-${t}`, tenantId: t });
      await dec.put({ decisionId: `d-${t}`, tenantId: t });
      await mtg.put({ meetingId: `m-${t}`, tenantId: t });
      await stk.put({ stakeholderId: `s-${t}`, tenantId: t });
    }
    const out = await featureDataExporter('assistant')!('exp14-a');
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    expect({
      commitments: ids(out.commitments, 'commitmentId'), decisions: ids(out.decisions, 'decisionId'),
      meetings: ids(out.meetings, 'meetingId'), stakeholders: ids(out.stakeholders, 'stakeholderId'),
    }).toEqual({ commitments: ['c-exp14-a'], decisions: ['d-exp14-a'], meetings: ['m-exp14-a'], stakeholders: ['s-exp14-a'] });
    expect(JSON.stringify(out)).not.toMatch(/exp14-b|exp14-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-fifteen production exporter returns the workspace\'s own rows, never another\'s', () => {
  it('production: tenant A\'s export holds A\'s vendors and plans, none of B\'s', async () => {
    // Same namespaces, keys and tenant functions as productionService; `exp15-a:x` checks the per-row tenant re-check.
    const ven = new DurableCollection<{ vendorId: string; tenantId: string }>('production:vendor', (v) => v.vendorId, undefined, (v) => v.tenantId);
    const pln = new DurableCollection<{ planId: string; tenantId: string }>('production:plan', (p) => p.planId, undefined, (p) => p.tenantId);
    for (const t of ['exp15-a', 'exp15-b', 'exp15-a:x']) {
      await ven.put({ vendorId: `v-${t}`, tenantId: t });
      await pln.put({ planId: `p-${t}`, tenantId: t });
    }
    const out = await featureDataExporter('production')!('exp15-a');
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    expect({ vendors: ids(out.vendors, 'vendorId'), plans: ids(out.plans, 'planId') }).toEqual({ vendors: ['v-exp15-a'], plans: ['p-exp15-a'] });
    expect(JSON.stringify(out)).not.toMatch(/exp15-b|exp15-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-sixteen creative-video exporter returns the workspace\'s own rows, never another\'s', () => {
  it('creative-video: tenant A\'s export holds A\'s generation jobs and likeness consents, none of B\'s', async () => {
    // Same namespaces, keys and tenant functions as videoJob.ts and likenessConsent.ts; `exp16-a:x` checks the per-row tenant re-check.
    const jobs = new DurableCollection<{ jobId: string; tenantId: string; requestHash: string }>('creative-video:job', (j) => j.jobId, undefined, (j) => j.tenantId);
    const cons = new DurableCollection<{ key: string; tenantId: string; userId: string; avatarId: string }>('creative-video:likeness-consent', (r) => r.key, undefined, (r) => r.tenantId);
    for (const t of ['exp16-a', 'exp16-b', 'exp16-a:x']) {
      await jobs.put({ jobId: `j-${t}`, tenantId: t, requestHash: `h-${t}` });
      await cons.put({ key: `k-${t}`, tenantId: t, userId: 'u-1', avatarId: 'av-1' });
    }
    const out = await featureDataExporter('creative-video')!('exp16-a');
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    expect({ jobs: ids(out.jobs, 'jobId'), likenessConsents: ids(out.likenessConsents, 'key') }).toEqual({ jobs: ['j-exp16-a'], likenessConsents: ['k-exp16-a'] });
    expect(JSON.stringify(out)).not.toMatch(/exp16-b|exp16-a:x/);
  });
});

describe('ADR 1227 P5 — the batch-seventeen channel-ingress exporter returns the workspace\'s own rows, never another\'s', () => {
  it('channel-ingress: tenant A\'s export holds A\'s lanes, approved senders and threads, and no pending sender', async () => {
    // Same namespaces and tenant functions as stores.ts; `exp17-a:x` checks the per-row tenant re-check.
    const mk = <T extends { tenantId: string }>(ns: string, key: (r: T) => string) => new DurableCollection<T>(ns, key, undefined, (r) => r.tenantId);
    const lanes = mk<{ laneKey: string; tenantId: string }>('channel-ingress:settings', (r) => r.laneKey);
    const snd = mk<{ key: string; tenantId: string }>('channel-ingress:sender', (r) => r.key);
    const thr = mk<{ threadKey: string; tenantId: string }>('channel-ingress:thread', (r) => r.threadKey);
    const pend = mk<{ key: string; tenantId: string }>('channel-ingress:pending', (r) => r.key);
    for (const t of ['exp17-a', 'exp17-b', 'exp17-a:x']) {
      await lanes.put({ laneKey: `l-${t}`, tenantId: t });
      await snd.put({ key: `s-${t}`, tenantId: t });
      await thr.put({ threadKey: `t-${t}`, tenantId: t });
      await pend.put({ key: `pending-${t}`, tenantId: t });
    }
    const out = await featureDataExporter('channel-ingress')!('exp17-a');
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    expect({ lanes: ids(out.lanes, 'laneKey'), approvedSenders: ids(out.approvedSenders, 'key'), threads: ids(out.threads, 'threadKey') })
      .toEqual({ lanes: ['l-exp17-a'], approvedSenders: ['s-exp17-a'], threads: ['t-exp17-a'] });
    expect(JSON.stringify(out)).not.toMatch(/exp17-b|exp17-a:x|pending-/);
  });
});

describe('ADR 1227 P5 — the batch-eighteen campaign exporters return the workspace\'s own rows, never another\'s', () => {
  it('campaign-journeys and campaign-studio: tenant A\'s export holds A\'s enrollments, send windows and plan links, none of B\'s', async () => {
    // Same namespaces, keys and tenant functions as the services; `exp18-a:x` checks the per-row tenant re-check.
    const enr = new DurableCollection<{ key: string; tenantId: string }>('campaign-journeys:enrollment', (e) => e.key);
    const pol = new DurableCollection<{ key: string; tenantId: string }>('campaign-journeys:send-policy', (p) => p.key, undefined, (p) => p.tenantId);
    const lnk = new DurableCollection<{ tenantId: string; canvasId: string; writeId?: string }>('campaign-studio:plan-link', (l) => `${l.tenantId}::${l.canvasId}`, undefined, (l) => l.tenantId);
    for (const t of ['exp18-a', 'exp18-b', 'exp18-a:x']) {
      await enr.put({ key: `${t}::j-1::c-1`, tenantId: t });
      await enr.put({ key: `${t}::@grp::g-1::c-1`, tenantId: t });
      await pol.put({ key: `pol-${t}`, tenantId: t });
      await lnk.put({ tenantId: t, canvasId: `cv-${t}`, writeId: `wr-${t}` });
    }
    const ids = (rows: readonly unknown[] | undefined, k: string): unknown[] => (rows ?? []).map((r) => (r as Record<string, unknown>)[k]);
    const cj = await featureDataExporter('campaign-journeys')!('exp18-a');
    const cs = await featureDataExporter('campaign-studio')!('exp18-a');
    expect({ enrollments: [...ids(cj.enrollments, 'key')].sort(), sendPolicies: ids(cj.sendPolicies, 'key'), planLinks: ids(cs.planLinks, 'canvasId') })
      .toEqual({ enrollments: ['exp18-a::@grp::g-1::c-1', 'exp18-a::j-1::c-1'], sendPolicies: ['pol-exp18-a'], planLinks: ['cv-exp18-a'] });
    expect(JSON.stringify([cj, cs])).not.toMatch(/exp18-b|exp18-a:x|wr-/);
  });
});

describe('ADR 1227 P5 — the batch-nineteen campaign-playbooks exporter returns the workspace\'s own rows, never another\'s', () => {
  it('campaign-playbooks: tenant A\'s export holds A\'s drafts, versions, layers, installations, slots and rollouts, none of B\'s', async () => {
    // Same namespaces, keys and tenant functions as the services; `exp19-a:x` checks the per-row tenant re-check.
    const sections: Array<[string, string]> = [
      ['campaign-playbooks:draft', 'drafts'], ['campaign-playbooks:version', 'versions'], ['campaign-playbooks:agency-layer', 'agencyLayers'],
      ['campaign-playbooks:install', 'installations'], ['campaign-playbooks:content', 'contentSlots'], ['campaign-playbooks:rollout', 'rollouts'],
    ];
    const idx = new DurableCollection<{ key: string; tenantId: string }>('campaign-playbooks:install-by-workflow', (r) => r.key, undefined, (r) => r.tenantId);
    for (const [ns] of sections) {
      const col = new DurableCollection<{ key: string; tenantId: string }>(ns, (r) => r.key, undefined, (r) => r.tenantId);
      for (const t of ['exp19-a', 'exp19-b', 'exp19-a:x']) await col.put({ key: `${ns}|${t}`, tenantId: t });
    }
    await idx.put({ key: 'idx-exp19-a', tenantId: 'exp19-a' });
    const out = await featureDataExporter('campaign-playbooks')!('exp19-a');
    for (const [ns, section] of sections) {
      expect((out[section] ?? []).map((r) => (r as { key: string }).key), section).toEqual([`${ns}|exp19-a`]);
    }
    expect(JSON.stringify(out)).not.toMatch(/exp19-b|exp19-a:x|idx-/);
  });
});

describe('ADR 1227 P5 — the batch-twenty campaign-intel exporter returns the workspace\'s own rows, never another\'s', () => {
  it('campaign-intel: tenant A\'s export holds A\'s settings, predictions, plans, caps and UTM rows, and no pacing or cap state', async () => {
    // Same namespaces and key prefixes as the services; `exp20-a:x` checks the per-row tenant re-check.
    const plain: Array<[string, string]> = [
      ['campaign-intel:attribution-settings', 'attributionSettings'], ['campaign-intel:realloc-plan', 'reallocationPlans'],
      ['campaign-intel:spend-cap', 'spendCaps'], ['campaign-intel:utm-policy', 'utmPolicies'], ['campaign-intel:utm-alias', 'utmAliases'],
    ];
    const ops = ['campaign-intel:pacing', 'campaign-intel:cap-state'];
    for (const ns of [...plain.map(([n]) => n), ...ops]) {
      const col = new DurableCollection<{ k: string; tenantId: string }>(ns, (r) => r.k, undefined, (r) => r.tenantId);
      for (const t of ['exp20-a', 'exp20-b', 'exp20-a:x']) await col.put({ k: `${t}::${ops.includes(ns) ? 'opstate' : ns}`, tenantId: t });
    }
    // Predictions carry a declared schema (ADR 1182 P5), so the seed is a whole row.
    const pred = new DurableCollection<Record<string, unknown> & { key: string; tenantId: string }>('campaign-intel:prediction', (p) => p.key);
    for (const t of ['exp20-a', 'exp20-b', 'exp20-a:x']) {
      await pred.put({
        key: `${t}::org-1::pr-1`, predictionId: 'pr-1', tenantId: t, orgId: 'org-1', kind: 'forecast', inputs: {}, result: [], assumptions: [], currency: null,
        historyFrom: '2026-11-01', historyTo: '2026-11-30', windowStart: '2026-12-01', windowEnd: '2026-12-31', createdBy: 'u-1', createdAt: '2026-12-01T00:00:00.000Z',
      });
    }
    const out = await featureDataExporter('campaign-intel')!('exp20-a');
    for (const [ns, section] of plain) expect((out[section] ?? []).map((r) => (r as { k: string }).k), section).toEqual([`exp20-a::${ns}`]);
    expect((out.predictions ?? []).map((r) => (r as { key: string }).key)).toEqual(['exp20-a::org-1::pr-1']);
    expect(JSON.stringify(out)).not.toMatch(/exp20-b|exp20-a:x|opstate/);
  });
});

describe('ADR 1227 P5 — the batch-twenty-one campaign-connectors exporter returns the workspace\'s own rows, never another\'s', () => {
  it('campaign-connectors: tenant A\'s export holds A\'s performance, feeds, pixels and sync settings, and no relay queue or sync state', async () => {
    // Same namespaces and key prefixes or tenant functions as the services; `exp21-a:x` checks the per-row tenant re-check.
    const exported: Array<[string, string]> = [
      ['campaign-connectors:perf', 'performance'], ['campaign-connectors:catalog-feed', 'catalogFeeds'],
      ['campaign-connectors:pixel', 'pixels'], ['campaign-connectors:connector-settings', 'syncSettings'],
    ];
    const ops = ['campaign-connectors:conversion', 'campaign-connectors:sync-state', 'campaign-connectors:backfill', 'campaign-connectors:catalog-push'];
    for (const ns of [...exported.map(([n]) => n), ...ops]) {
      const col = new DurableCollection<{ k: string; id: string; key: string; tenantId: string }>(ns, (r) => r.k, undefined, (r) => r.tenantId);
      // `id` and `key` repeat `k`: the indexed stores (pixels by `id`, sync settings by `key`) rebuild
      // their tenant index from their own key on first read, so the seed must carry it.
      for (const t of ['exp21-a', 'exp21-b', 'exp21-a:x']) {
        const k = `${t}::${ops.includes(ns) ? 'opstate' : ns}`;
        await col.put({ k, id: k, key: k, tenantId: t });
      }
    }
    const out = await featureDataExporter('campaign-connectors')!('exp21-a');
    for (const [ns, section] of exported) expect((out[section] ?? []).map((r) => (r as { k: string }).k), section).toEqual([`exp21-a::${ns}`]);
    expect(JSON.stringify(out)).not.toMatch(/exp21-b|exp21-a:x|opstate/);
  });
});

/** Batches twenty-two to thirty-seven: seed rows into a namespace the way its
 *  service keys them, under three tenants (`a`, `b`, and `a:x`, whose id begins with
 *  `a`'s), and read them back through the registered exporter. */
type Row = Record<string, unknown> & { k: string };
async function seed(ns: string, tenantOf: (r: Row) => string, rows: Row[], keyOf: (r: Row) => string = (r) => r.k): Promise<void> {
  // A row without `k` was written by another test or the service: no tenant here, so the
  // index build below skips it rather than writing a marker with no id.
  const col = new DurableCollection<Row>(ns, keyOf, undefined, (r) => (typeof r.k === 'string' ? tenantOf(r) : ''));
  for (const r of rows) await col.put(r);
  // Mark the tenant index built from these rows' own keys. Otherwise the service's first
  // indexed read rebuilds it with the service's key function, which these partial rows
  // do not carry (a null marker).
  await col.ensureTenantIndex();
}
const three = (p: string): [string, string, string] => [`${p}-a`, `${p}-b`, `${p}-a:x`];
async function exportAll(id: string, tenantId: string): Promise<Record<string, unknown[]>> {
  const paged = featureDataPagedExporter(id);
  if (!paged) return Object.fromEntries(Object.entries(await featureDataExporter(id)!(tenantId)).map(([k, v]) => [k, [...v]]));
  const out: Record<string, unknown[]> = {};
  let cursor: string | undefined;
  for (let i = 0; i < 200; i += 1) { // limit 2 walks every page boundary
    const page = await paged(tenantId, { limit: 2, ...(cursor ? { cursor } : {}) });
    for (const [k, v] of Object.entries(page.sections)) out[k] = [...(out[k] ?? []), ...v];
    if (!page.nextCursor) return out;
    cursor = page.nextCursor;
  }
  throw new Error(`${id}: the paged export did not end`);
}
const keysOf = (rows: unknown[] | undefined): string[] => (rows ?? []).map((r) => (r as { k: string }).k).sort();

describe('ADR 1227 P5 — batches twenty-two to thirty-seven: each exporter returns the workspace\'s own rows, never another\'s', () => {
  it('cms: page versions, sections, grants, components, redirects, releases, proposals and visits; no schedule markers', async () => {
    const [a, b, ax] = three('exp22');
    const tid = (r: Row) => r.tenantId as string;
    const exported: Array<[string, string]> = [['cms:pageversion', 'pageVersions'], ['cms:redirect', 'redirects']];
    for (const [ns] of exported) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}::${ns}`, tenantId: t, orgId: 'o1' })));
    await seed('cms:sharedsection', tid, [a, b, ax].map((t) => ({ k: `${t}::sec`, tenantId: t, orgId: 'o1' })));
    await seed('cms:localegrant', tid, [a, b, ax].map((t) => ({ k: `${t}:o1:grant`, tenantId: t, orgId: 'o1' })));
    await seed('cms:scheduled', tid, [a, b, ax].map((t) => ({ k: `${t}::opstate`, tenantId: t })));
    const out = await exportAll('cms', a);
    expect(keysOf(out.pageVersions)).toEqual([`${a}::cms:pageversion`]);
    expect(keysOf(out.redirects)).toEqual([`${a}::cms:redirect`]);
    expect(keysOf(out.sharedSections)).toEqual([`${a}::sec`]);
    expect(keysOf(out.localeGrants)).toEqual([`${a}:o1:grant`]);
    expect(JSON.stringify(out)).not.toMatch(/exp22-b|exp22-a:x|opstate/);
  });

  it('documents: documents, their versions and templates; no canvas map', async () => {
    const [a, b, ax] = three('exp23');
    const tid = (r: Row) => r.tenantId as string;
    await seed('documents:doc', tid, [a, b, ax].map((t) => ({ k: `${t}-doc`, documentId: `${t}-doc`, tenantId: t })));
    await seed('documents:version', tid, [a, b, ax].map((t) => ({ k: `${t}-doc:1`, documentId: `${t}-doc`, tenantId: t })));
    await seed('documents:template', tid, [a, b, ax].map((t) => ({ k: `${t}-tpl`, tenantId: t })));
    await seed('documents:canvasmap', tid, [a, b, ax].map((t) => ({ k: `${t}-opstate`, tenantId: t, documentId: `${t}-doc` })));
    const out = await exportAll('documents', a);
    expect(keysOf(out.documents)).toEqual([`${a}-doc`]);
    expect(keysOf(out.versions)).toEqual([`${a}-doc:1`]);
    expect(keysOf(out.templates)).toEqual([`${a}-tpl`]);
    expect(JSON.stringify(out)).not.toMatch(/exp23-b|exp23-a:x|opstate/);
  });

  it('kb: collections, documents and revisions; no embeddings', async () => {
    const [a, b, ax] = three('exp24');
    const tid = (r: Row) => r.tenantId as string;
    for (const ns of ['kb:collection', 'kb:document', 'kb:docrev']) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}:o1:${ns}`, tenantId: t })));
    await seed('kb:veccache', tid, [a, b, ax].map((t) => ({ k: `${t}:opstate`, tenantId: t })));
    const out = await exportAll('kb', a);
    expect(keysOf(out.collections)).toEqual([`${a}:o1:kb:collection`]);
    expect(keysOf(out.documents)).toEqual([`${a}:o1:kb:document`]);
    expect(keysOf(out.revisions)).toEqual([`${a}:o1:kb:docrev`]);
    expect(JSON.stringify(out)).not.toMatch(/exp24-b|exp24-a:x|opstate/);
  });

  it('email: templates, campaigns, sends, engagement, topics, settings and webhooks; no link tokens', async () => {
    const [a, b, ax] = three('exp25');
    const tid = (r: Row) => r.tenantId as string;
    const indexed: Array<[string, string]> = [
      ['email:template', 'templates'], ['email:template-version', 'templateVersions'], ['email:campaign', 'campaigns'],
      ['email:sendlog', 'sends'], ['email:topic', 'topics'], ['email:webhook-config', 'bounceWebhooks'],
    ];
    for (const [ns] of indexed) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}::${ns}`, tenantId: t })));
    for (const ns of ['email:engagement', 'email:settings']) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}::${ns}`, tenantId: t })));
    await seed('email:engagement-token', tid, [a, b, ax].map((t) => ({ k: `${t}::opstate`, tenantId: t })));
    const out = await exportAll('email', a);
    for (const [ns, section] of indexed) expect(keysOf(out[section]), section).toEqual([`${a}::${ns}`]);
    expect(keysOf(out.engagement)).toEqual([`${a}::email:engagement`]);
    expect(keysOf(out.settings)).toEqual([`${a}::email:settings`]);
    expect(JSON.stringify(out)).not.toMatch(/exp25-b|exp25-a:x|opstate/);
  });

  it('marketplace, publishing and bi: reviews, imported skills, page SEO and metrics', async () => {
    const [a, b, ax] = three('exp26');
    const tid = (r: Row) => r.tenantId as string;
    for (const ns of ['marketplace:review', 'marketplace:imported-skill', 'bi:metric']) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}::${ns}`, tenantId: t })));
    await seed('publishing:seo', tid, [a, b, ax].map((t) => ({ k: `${t}:o1:p1`, tenantId: t })));
    const mkt = await exportAll('marketplace', a);
    expect(keysOf(mkt.reviews)).toEqual([`${a}::marketplace:review`]);
    expect(keysOf(mkt.importedSkills)).toEqual([`${a}::marketplace:imported-skill`]);
    const pub = await exportAll('publishing', a);
    expect(keysOf(pub.seo)).toEqual([`${a}:o1:p1`]);
    const bi = await exportAll('bi', a);
    expect(keysOf(bi.metrics)).toEqual([`${a}::bi:metric`]);
    expect(JSON.stringify([mkt, pub, bi])).not.toMatch(/exp26-b|exp26-a:x/);
  });

  it('media: folders, assets without their serve token, and usage edges', async () => {
    const [a, b, ax] = three('exp27');
    const tid = (r: Row) => r.tenantId as string;
    await seed('media:collection', tid, [a, b, ax].map((t) => ({ k: `${t}-folder`, tenantId: t })));
    await seed('media:asset', tid, [a, b, ax].map((t) => ({ k: `${t}-asset`, assetId: `${t}-asset`, tenantId: t, orgId: 'o1', serveToken: `secret-${t}` })));
    await seed('media:usage', tid, [a, b, ax].map((t) => ({ k: `${t}-use`, tenantId: t })));
    const out = await exportAll('media', a);
    expect(keysOf(out.folders)).toEqual([`${a}-folder`]);
    expect(keysOf(out.assets)).toEqual([`${a}-asset`]);
    expect(keysOf(out.usage)).toEqual([`${a}-use`]);
    expect(JSON.stringify(out)).not.toMatch(/exp27-b|exp27-a:x|secret-/);
  });

  it('profiles and users: profiles, the directory, and accounts without session state', async () => {
    const [a, b, ax] = three('exp28');
    await seed('profiles:profile', (r) => r.tenantId as string, [a, b, ax].map((t) => ({ k: `${t}-u1`, tenantId: t })));
    await seed('profiles:ws-share', (r) => r.workspaceId as string, [a, b, ax].map((t) => ({ k: `${t}-share`, workspaceId: t })));
    await seed('users:user', (r) => r.tenantId as string, [a, b, ax].map((t) => ({ k: `${t}-user`, tenantId: t, sessionEpoch: 7, revokedFamilies: [{ fid: 'fam-secret', until: 1 }] })));
    const prof = await exportAll('profiles', a);
    expect(keysOf(prof.profiles)).toEqual([`${a}-u1`]);
    expect(keysOf(prof.directory)).toEqual([`${a}-share`]);
    const users = await exportAll('users', a);
    expect(keysOf(users.users)).toEqual([`${a}-user`]);
    expect(JSON.stringify(users)).not.toMatch(/sessionEpoch|fam-secret/);
    expect(JSON.stringify([prof, users])).not.toMatch(/exp28-b|exp28-a:x/);
  });

  it('billing: subscription, balance, bundles, coupons and invoices; no checkout sessions', async () => {
    const [a, b, ax] = three('exp29');
    const tid = (r: Row) => r.tenantId as string;
    for (const ns of ['billing:subscription', 'billing:token-balance', 'billing:bundle-entitlement']) await seed(ns, tid, [a, b, ax].map((t) => ({ k: t, tenantId: t, ns })));
    await seed('billing:coupon', tid, [a, b, ax].map((t) => ({ k: `${t}:CODE`, tenantId: t })));
    await seed('billing:invoice', tid, [a, b, ax].map((t) => ({ k: `${t}-inv`, tenantId: t })));
    await seed('billing:checkout', tid, [a, b, ax].map((t) => ({ k: `${t}-opstate`, tenantId: t })));
    const out = await exportAll('billing', a);
    for (const s of ['subscription', 'tokenBalance', 'bundles']) expect(keysOf(out[s]), s).toEqual([a]);
    expect(keysOf(out.coupons)).toEqual([`${a}:CODE`]);
    expect(keysOf(out.invoices)).toEqual([`${a}-inv`]);
    expect(JSON.stringify(out)).not.toMatch(/exp29-b|exp29-a:x|opstate/);
  });

  it('commerce-connect: seller, payouts, listings, purchases, sales and disputes; no counterparty ids', async () => {
    const [a, b, ax] = three('exp30');
    await seed('commerce-connect:seller', (r) => r.tenantId as string, [a, b, ax].map((t) => ({ k: t, tenantId: t, stripeAccountId: `acct-${t}`, onboardingState: 'complete' })));
    await seed('commerce-connect:payout', (r) => r.tenantId as string, [a, b, ax].map((t) => ({ k: `${t}-po`, tenantId: t })));
    await seed('commerce-connect:paid-listing', (r) => r.sellerTenantId as string, [a, b, ax].map((t) => ({ k: `${t}-pack`, sellerTenantId: t, state: 'active', stateMeta: { by: 'op-secret', at: '2026-12-01T00:00:00Z', reason: 'approved' } })));
    // a buys from b; b buys from a: a sees one purchase and one sale, never b's id.
    await seed('commerce-connect:order', (r) => r.buyerTenantId as string, [
      { k: 'ord-ab', orderId: 'ord-ab', buyerTenantId: a, sellerTenantId: b },
      { k: 'ord-ba', orderId: 'ord-ba', buyerTenantId: b, sellerTenantId: a },
    ]);
    await seed('commerce-connect:order-by-seller', (r) => r.sellerTenantId as string, [
      { k: 'ord-ab', orderId: 'ord-ab', sellerTenantId: b }, { k: 'ord-ba', orderId: 'ord-ba', sellerTenantId: a },
    ]);
    await seed('commerce-connect:dispute', (r) => r.sellerTenantId as string, [a, b, ax].map((t) => ({ k: `${t}-dp`, sellerTenantId: t })));
    const out = await exportAll('commerce-connect', a);
    expect(keysOf(out.seller)).toEqual([a]);
    expect(keysOf(out.payouts)).toEqual([`${a}-po`]);
    expect(keysOf(out.paidListings)).toEqual([`${a}-pack`]);
    expect(keysOf(out.purchases)).toEqual(['ord-ab']);
    expect(keysOf(out.sales)).toEqual(['ord-ba']);
    expect(keysOf(out.disputes)).toEqual([`${a}-dp`]);
    expect(JSON.stringify(out)).not.toMatch(/exp30-b|exp30-a:x|op-secret/);
    // `a`'s export left `a:x`'s index alone: `a:x` still reads its own rows.
    const nested = await exportAll('commerce-connect', ax);
    expect(keysOf(nested.paidListings)).toEqual([`${ax}-pack`]);
    expect(keysOf(nested.disputes)).toEqual([`${ax}-dp`]);
  });

  it('entities (paged): the schema first, then every type\'s rows across page boundaries', async () => {
    const [a, b, ax] = three('exp31');
    const tid = (r: Row) => r.tenantId as string;
    await seed('entity:type', tid, [a, b, ax].map((t) => ({ k: `${t}-type`, typeId: `${t}-type`, tenantId: t })), (r) => r.typeId as string);
    await seed('entity:record', tid, [a, b, ax].flatMap((t) => [1, 2, 3].map((n) => ({ k: `${t}-type|r${n}`, recordKey: `${t}-type|r${n}`, tenantId: t }))), (r) => r.recordKey as string);
    await seed('entity:taxonomy', tid, [a, b, ax].map((t) => ({ k: `${t}-tax`, tenantId: t })));
    const out = await exportAll('entities', a);
    expect(keysOf(out.types)).toEqual([`${a}-type`]);
    expect(keysOf(out.taxonomies)).toEqual([`${a}-tax`]);
    expect(keysOf(out.records)).toEqual([1, 2, 3].map((n) => `${a}-type|r${n}`));
    expect(JSON.stringify(out)).not.toMatch(/exp31-b|exp31-a:x/);
  });

  it('analytics and cdp (paged): events, links, aggregates, schemas and collected events; no salts or tombstones', async () => {
    const [a, b, ax] = three('exp32');
    const tid = (r: Row) => r.tenantId as string;
    await seed('analytics:event', tid, [a, b, ax].flatMap((t) => [1, 2, 3].map((n) => ({ k: `${t}-ev${n}`, tenantId: t }))));
    await seed('analytics:identity-link', tid, [a, b, ax].map((t) => ({ k: `${t}::sess`, tenantId: t })));
    await seed('analytics:heat', tid, [a, b, ax].map((t) => ({ k: `${t}-heat`, tenantId: t })));
    await seed('analytics:visitor-salt', (r) => r.k, [{ k: 'salt-secret' }]);
    const an = await exportAll('analytics', a);
    expect(keysOf(an.events)).toEqual([1, 2, 3].map((n) => `${a}-ev${n}`));
    expect(keysOf(an.identityLinks)).toEqual([`${a}::sess`]);
    expect(keysOf(an.heatmaps)).toEqual([`${a}-heat`]);
    await seed('cdp:event-schema', tid, [a, b, ax].map((t) => ({ k: `${t}-schema`, tenantId: t })));
    await seed('cdp:collected-event', tid, [a, b, ax].flatMap((t) => [
      { k: `${t}-ce1`, eventId: `${t}-ce1`, tenantId: t }, { k: `${t}-ce2`, eventId: `${t}-ce2`, tenantId: t, deleted: true },
    ]), (r) => r.eventId as string);
    const cdp = await exportAll('cdp', a);
    expect(keysOf(cdp.eventSchemas)).toEqual([`${a}-schema`]);
    expect(keysOf(cdp.collectedEvents)).toEqual([`${a}-ce1`]);
    expect(JSON.stringify([an, cdp])).not.toMatch(/exp32-b|exp32-a:x|salt-secret/);
  });

  it('campaign-ops: clients, jobs, requests and reports; no approval links or held bytes', async () => {
    const [a, b, ax] = three('exp33');
    const tid = (r: Row) => r.tenantId as string;
    const exported: Array<[string, string]> = [
      ['campaign-ops:client', 'clients'], ['campaign-ops:job', 'jobs'], ['campaign-ops:request', 'requests'],
      ['campaign-ops:changeset', 'changeSets'], ['campaign-ops:report', 'reports'], ['campaign-ops:client-decision', 'clientDecisions'],
    ];
    for (const [ns] of exported) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}::${ns}`, tenantId: t })));
    for (const ns of ['campaign-ops:approval-link', 'campaign-ops:intake-bytes']) await seed(ns, tid, [a, b, ax].map((t) => ({ k: `${t}::opstate`, tenantId: t })));
    const out = await exportAll('campaign-ops', a);
    for (const [ns, section] of exported) expect(keysOf(out[section]), section).toEqual([`${a}::${ns}`]);
    expect(JSON.stringify(out)).not.toMatch(/exp33-b|exp33-a:x|opstate/);
    // `a`'s export left `a:x`'s index alone: `a:x` still reads its own rows.
    const nested = await exportAll('campaign-ops', ax);
    for (const [ns, section] of exported) expect(keysOf(nested[section]), section).toEqual([`${ax}::${ns}`]);
  });
});
