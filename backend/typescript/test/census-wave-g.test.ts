/**
 * ADR 0464 §9, census wave G (user decisions 2026-11-28, corrected 2026-11-30).
 *
 * The last 34 stores left the census baseline, which is now empty. Most already had
 * an eraser and only gained a declaration. This file pins the parts that are new
 * behaviour:
 *  - config and ledger rows that kept the id of the member who last saved them now
 *    replace it with the erased marker and keep the row. Since the 2026-11-30 merge with
 *    CAT-9 / CAT-11, most of those rows are erased by main's erasers; these cases pin
 *    the behaviour whichever eraser provides it;
 *  - the four host-global operator rows are NOT reached (user decision 2026-11-30):
 *    a tenant-scoped DSAR names a caller-supplied key, so it must never rewrite host
 *    configuration;
 *  - the promotion policy's revision is bumped, because its callers compare it;
 *  - a vendor contact's email is cleared for an email-keyed DSAR, and the vendor kept;
 *  - the sync-binding eraser now matches every spelling of the key, so a `user:`-form
 *    DSAR reaches a row that stores the bare id.
 * Every case runs through the real `eraseSubject` fan-out of a booted app, so the
 * eraser registration is pinned along with the eraser.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

let n = 0;
const tenant = (): string => `tenant-wave-g-${++n}`;
const SUBJECT = 'u-wave-g-subject';
const OTHER = 'u-wave-g-other';
const now = (): string => new Date().toISOString();

// Raw views of the stores, with each collection's own key function.
type Row = Record<string, unknown>;
const s = (v: unknown): string => v as string;
const view = (ns: string, key: (r: Row) => string, tenantOf?: (r: Row) => string): DurableCollection<Row> =>
  new DurableCollection<Row>(ns, key, undefined, tenantOf);
const byTenantId = (r: Row): string => s(r.tenantId);
const policies = view('agent-deployment-policies', (r) => `${s(r.tenant)}::${s(r.agentId)}`, (r) => s(r.tenant));
const firewallRules = view('capability-firewall:rules', (r) => s(r.tenantId));
const platformRules = view('capability-firewall:platform-rules', () => 'platform');
const oauthClients = view('connections:oauth-client', (r) => s(r.provider));
const emailSettings = view('email:settings', (r) => `${s(r.tenantId)}::${s(r.orgId)}`);
const plans = view('production:plan', (r) => s(r.planId), byTenantId);
const seo = view('publishing:seo', (r) => `${s(r.tenantId)}:${s(r.orgId)}:${s(r.pageId)}`);
const intake = view('service-desk:config', (r) => s(r.tenantId), byTenantId);
const stock = view('commerce:stock-movement', (r) => s(r.movementId), byTenantId);
const promotions = view('env:promotion', (r) => s(r.promotionId), byTenantId);
const heartbeat = view('heartbeat-admin', (r) => s(r.id));
const managedTier = view('managed-tier', (r) => s(r.id));
const vendors = view('production:vendor', (r) => s(r.vendorId), byTenantId);
const syncBindings = view('app-builder:sync-binding', (r) => s(r.id), byTenantId);

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

describe('a tenant row keeps its config, and its last editor is replaced', () => {
  it('promotion policy, rule set, email settings, production plan, page SEO, intake config, stock ledger, promotion ledger', async () => {
    const t = tenant();
    await policies.put({ tenant: t, agentId: 'agent-a', approval: { onActivate: true }, revision: 4, updatedAt: now(), updatedBy: SUBJECT });
    await policies.put({ tenant: t, agentId: 'agent-b', revision: 2, updatedAt: now(), updatedBy: OTHER });
    await firewallRules.put({ tenantId: t, rules: [{ id: 'r1', verdict: 'deny' }], updatedBy: SUBJECT, updatedAt: now() });
    await emailSettings.put({ tenantId: t, orgId: 'o1', senderAddress: 'news@example.org', updatedBy: SUBJECT, updatedAt: now() });
    await emailSettings.put({ tenantId: t, orgId: 'o2', senderAddress: '', updatedBy: OTHER, updatedAt: now() });
    await plans.put({ planId: `${t}-plan-1`, tenantId: t, orgId: 'o1', status: 'approved', updatedAt: now(), updatedBy: SUBJECT });
    await seo.put({ tenantId: t, orgId: 'o1', pageId: 'p1', metaTitle: 'Home', noindex: false, updatedBy: SUBJECT, updatedAt: now() });
    await intake.put({ tenantId: t, defaultOrgId: 'o1', updatedBy: SUBJECT, updatedAt: now() });
    await stock.put({ movementId: `${t}-m1`, tenantId: t, orgId: 'o1', productId: 'p1', delta: -2, inventoryAfter: 8, reason: 'manual-adjust', actor: SUBJECT, at: now() });
    await stock.put({ movementId: `${t}-m2`, tenantId: t, orgId: 'o1', productId: 'p1', delta: 5, inventoryAfter: 13, reason: 'manual-adjust', actor: OTHER, at: now() });
    await promotions.put({ promotionId: `${t}-pr1`, tenantId: t, from: 'staging', to: 'production', actor: SUBJECT, at: now() });

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await policies.get(`${t}::agent-a`), 'kept, policy unchanged (main\'s CAT-11 eraser leaves the revision as it was)').toMatchObject({ updatedBy: ERASED_USER_REF, approval: { onActivate: true }, revision: 4 });
    expect(await firewallRules.get(t)).toMatchObject({ updatedBy: ERASED_USER_REF, rules: [{ id: 'r1', verdict: 'deny' }] });
    expect(await emailSettings.get(`${t}::o1`), 'the org mailbox stays').toMatchObject({ updatedBy: ERASED_USER_REF, senderAddress: 'news@example.org' });
    expect(await plans.get(`${t}-plan-1`)).toMatchObject({ updatedBy: ERASED_USER_REF, status: 'approved' });
    expect(await seo.get(`${t}:o1:p1`)).toMatchObject({ updatedBy: ERASED_USER_REF, metaTitle: 'Home' });
    expect(await intake.get(t)).toMatchObject({ updatedBy: ERASED_USER_REF, defaultOrgId: 'o1' });
    expect(await stock.get(`${t}-m1`), 'the ledger stays honest (main\'s eraseCommerce marker)').toMatchObject({ actor: 'erased:subject', delta: -2, inventoryAfter: 8 });
    expect(await promotions.get(`${t}-pr1`), 'the promotion ledger keeps its actor (main\'s CAT-9 retention, user decision 2026-11-30)').toMatchObject({ actor: SUBJECT, to: 'production' });

    expect(await policies.get(`${t}::agent-b`), 'another member is untouched').toMatchObject({ updatedBy: OTHER, revision: 2 });
    expect(await emailSettings.get(`${t}::o2`)).toMatchObject({ updatedBy: OTHER });
    expect(await stock.get(`${t}-m2`)).toMatchObject({ actor: OTHER });
  });

  it('another tenant that names the same member is untouched', async () => {
    const t = tenant();
    // A tenant id with a colon (personal tenants are `user:<hash>`) whose SEO keys start
    // with `${t}:`, so the prefix listing returns them and only the tenant re-check skips them.
    const elsewhere = `${t}:x`;
    await seo.put({ tenantId: elsewhere, orgId: 'o1', pageId: 'p1', noindex: false, updatedBy: SUBJECT, updatedAt: now() });
    await policies.put({ tenant: elsewhere, agentId: 'agent-a', revision: 1, updatedAt: now(), updatedBy: SUBJECT });
    await stock.put({ movementId: `${elsewhere}-m1`, tenantId: elsewhere, orgId: 'o1', productId: 'p1', delta: 1, inventoryAfter: 1, reason: 'manual-adjust', actor: SUBJECT, at: now() });
    await eraseSubject(t, SUBJECT);
    expect(await seo.get(`${elsewhere}:o1:p1`)).toMatchObject({ updatedBy: SUBJECT });
    expect(await policies.get(`${elsewhere}::agent-a`)).toMatchObject({ updatedBy: SUBJECT, revision: 1 });
    expect(await stock.get(`${elsewhere}-m1`)).toMatchObject({ actor: SUBJECT });
  });
});

describe('a host-global row is never rewritten by a tenant-scoped erasure', () => {
  it('platform rules, OAuth client, heartbeat and managed-tier settings keep their editor', async () => {
    await platformRules.put({ id: 'platform', rules: [{ id: 'p1', verdict: 'deny' }], updatedBy: SUBJECT, updatedAt: now() });
    await oauthClients.put({ provider: 'google', clientId: 'cid-g', secret: { ct: 'sealed' }, updatedBy: SUBJECT, updatedAt: now() });
    await oauthClients.put({ provider: 'slack', clientId: 'cid-s', secret: { ct: 'sealed' }, updatedBy: OTHER, updatedAt: now() });
    await heartbeat.put({ id: 'default', status: 'enabled', updatedBy: SUBJECT, updatedAt: now() });
    await managedTier.put({ id: 'default', provider: 'anthropic', updatedBy: SUBJECT, updatedAt: now() });

    const out = await eraseSubject(tenant(), `user:${SUBJECT}`); // a `user:`-form key over the bare stored id
    expect(out.failed, JSON.stringify(out)).toBe(0);

    // A workspace admin can name any key, the superadmin's included (subjectErasure.ts,
    // WF-TWIN-3), so none of these host rows may change.
    expect(await platformRules.get('platform')).toMatchObject({ updatedBy: SUBJECT });
    expect(await oauthClients.get('google')).toMatchObject({ updatedBy: SUBJECT, secret: { ct: 'sealed' } });
    expect(await heartbeat.get('default')).toMatchObject({ updatedBy: SUBJECT });
    expect(await managedTier.get('default')).toMatchObject({ updatedBy: SUBJECT });
  });
});

describe('sync-binding: a `user:`-form DSAR reaches a row that stores the bare id', () => {
  it('boundBy is tombstoned; the repo coordinates stay', async () => {
    const t = tenant();
    await syncBindings.put({ id: `${t}:c1`, tenantId: t, canvasId: 'c1', owner: 'acme', repo: 'site', branch: 'main', boundBy: SUBJECT, boundAt: now() });
    await syncBindings.put({ id: `${t}:c2`, tenantId: t, canvasId: 'c2', owner: 'acme', repo: 'docs', branch: 'main', boundBy: OTHER, boundAt: now() });
    const out = await eraseSubject(t, `user:${SUBJECT}`);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect(await syncBindings.get(`${t}:c1`)).toMatchObject({ boundBy: 'erased:subject', repo: 'site' });
    expect(await syncBindings.get(`${t}:c2`)).toMatchObject({ boundBy: OTHER });
  });
});

describe('production:vendor: an email DSAR clears the vendor contact, the vendor stays', () => {
  it('only an exact, case-folded email match; an opaque id never matches an address', async () => {
    const t = tenant();
    await vendors.put({ vendorId: `${t}-v1`, tenantId: t, orgId: 'o1', type: 'studio', name: 'Lumen Studio', contactEmail: 'Jo@Lumen.example', capabilities: [], priceRanges: [], pastProjects: [], portfolioAssetTokens: [], contractStatus: 'active', createdBy: OTHER, createdAt: now(), updatedAt: now() });
    await vendors.put({ vendorId: `${t}-v2`, tenantId: t, orgId: 'o1', type: 'studio', name: 'Other Co', contactEmail: 'sam@other.example', capabilities: [], priceRanges: [], pastProjects: [], portfolioAssetTokens: [], contractStatus: 'active', createdBy: OTHER, createdAt: now(), updatedAt: now() });

    const byId = await eraseSubject(t, 'jo'); // an opaque key is never compared to an address
    expect(byId.failed, JSON.stringify(byId)).toBe(0);
    expect(await vendors.get(`${t}-v1`)).toMatchObject({ contactEmail: 'Jo@Lumen.example' });

    const out = await eraseSubject(t, 'JO@lumen.example');
    expect(out.failed, JSON.stringify(out)).toBe(0);
    const v1 = await vendors.get(`${t}-v1`);
    expect(v1, 'the vendor is kept').toMatchObject({ name: 'Lumen Studio', contractStatus: 'active' });
    expect(v1 && 'contactEmail' in v1, 'the contact email is gone').toBe(false);
    expect(await vendors.get(`${t}-v2`)).toMatchObject({ contactEmail: 'sam@other.example' });
  });
});
