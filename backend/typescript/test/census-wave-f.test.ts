/**
 * ADR 0464 §9, census wave F (user decisions 2026-11-27).
 *
 * Twenty-one stores left the census baseline. Eleven were already reached by their
 * feature's eraser and only gained a declaration; two hold no person. This file
 * pins the parts that are new behaviour:
 *  - campaign-brief had no eraser. Its seven stores now keep every row and replace
 *    the author's id (`createdBy`, a version snapshot's `actor`) with the erased
 *    marker, without bumping a version;
 *  - five more records kept a member id that nothing erased (connector settings,
 *    a send policy, a campaign version, the workspace key policy, a replay
 *    attestation). The id is replaced and the record kept;
 *  - two short-lived rows are deleted: the replay playback grants a member viewed
 *    under, and the CLI sign-ins a member approved (with their user-code pointer).
 * Every case runs through the real `eraseSubject` fan-out of a booted app, so the
 * eraser registration is pinned along with the eraser.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

let n = 0;
const tenant = (): string => `tenant-wave-f-${++n}`;
const SUBJECT = 'u-wave-f-subject';
const OTHER = 'u-wave-f-other';
const now = (): string => new Date().toISOString();
const later = (): string => new Date(Date.now() + 5 * 60_000).toISOString();

// Raw views of the stores, with each collection's own key function.
type Row = { tenantId: string } & Record<string, unknown>;
const view = (ns: string, key: (r: Row) => string, indexed = true): DurableCollection<Row> =>
  new DurableCollection<Row>(ns, key, undefined, indexed ? (r) => r.tenantId : undefined);
const s = (v: unknown): string => v as string;
const briefs = view('campaign-brief:brief', (r) => `${r.tenantId}::${s(r.id)}`, false);
const briefVersions = view('campaign-brief:briefversion', (r) => s(r.versionId), false);
const personas = view('campaign-brief:persona', (r) => `${r.tenantId}::${s(r.id)}`, false);
const hooks = view('campaign-brief:hook', (r) => `${r.tenantId}::${s(r.orgId)}::${s(r.id)}`, false);
const angles = view('campaign-brief:ad-angle', (r) => `${r.tenantId}::${s(r.briefId)}::${s(r.id)}`, false);
const packs = view('campaign-brief:targeting-pack', (r) => `${r.tenantId}::${s(r.briefId)}::${s(r.platform)}`, false);
const voc = view('campaign-brief:voc-evidence', (r) => `${r.tenantId}::${s(r.briefId)}::${s(r.id)}`, false);
const connectorSettings = view('campaign-connectors:connector-settings', (r) => s(r.key));
const sendPolicies = view('campaign-journeys:send-policy', (r) => s(r.key));
const campaignVersions = view('campaign-orchestration:campaignversion', (r) => s(r.versionId), false);
const keyPolicies = view('devkey:policy', (r) => r.tenantId);
const eligibility = view('analytics:replay-org-eligibility', (r) => `${r.tenantId}:${s(r.orgId)}`);
const grants = view('analytics:replay-playback-grant', (r) => `${r.tenantId}:${s(r.orgId)}:${s(r.sessionId)}:${s(r.viewer)}`);
const cliLogins = new DurableCollection<Record<string, unknown>>('devkey:cli-login', (r) => s(r.loginId));
const cliUserCodes = new DurableCollection<Record<string, unknown>>('devkey:cli-login-usercode', (r) => s(r.userCode));

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

async function seedCampaignBrief(t: string, actor: string, id: string): Promise<void> {
  await briefs.put({ tenantId: t, id, orgId: t, name: `Brief ${id}`, version: 3, status: 'approved', createdBy: actor, createdAt: now(), updatedAt: now() });
  await briefVersions.put({ versionId: `${t}::${id}::v3`, tenantId: t, orgId: t, briefId: id, version: 3, snapshot: { name: `Brief ${id}` }, actor, at: now(), seq: 1 });
  await personas.put({ tenantId: t, id: `p-${id}`, orgId: t, name: 'Ops lead', createdBy: actor, createdAt: now(), updatedAt: now() });
  await hooks.put({ tenantId: t, orgId: t, id: `h-${id}`, text: 'Stop guessing', createdBy: actor, createdAt: now() });
  await angles.put({ tenantId: t, briefId: id, id: `a-${id}`, title: 'Time saved', createdBy: actor, createdAt: now() });
  await packs.put({ tenantId: t, briefId: id, platform: 'meta', audiences: [], createdBy: actor, createdAt: now() });
  await voc.put({ tenantId: t, briefId: id, id: `e-${id}`, quote: 'It took us a week.', createdBy: actor, createdAt: now() });
}

describe('campaign-brief: every row is kept and its author replaced', () => {
  it('brief, version snapshot, persona, hook, angle, targeting pack and VoC evidence', async () => {
    const t = tenant();
    await seedCampaignBrief(t, SUBJECT, 'b1');
    await seedCampaignBrief(t, OTHER, 'b2');

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await briefs.get(`${t}::b1`), 'not an edit: same version, still approved').toMatchObject({ createdBy: ERASED_USER_REF, version: 3, status: 'approved', name: 'Brief b1' });
    expect(await briefVersions.get(`${t}::b1::v3`)).toMatchObject({ actor: ERASED_USER_REF, version: 3 });
    expect(await briefVersions.listByPrefix(`${t}::b1::`), 'no new snapshot captured').toHaveLength(1);
    expect(await personas.get(`${t}::p-b1`)).toMatchObject({ createdBy: ERASED_USER_REF, name: 'Ops lead' });
    expect(await hooks.get(`${t}::${t}::h-b1`)).toMatchObject({ createdBy: ERASED_USER_REF, text: 'Stop guessing' });
    expect(await angles.get(`${t}::b1::a-b1`)).toMatchObject({ createdBy: ERASED_USER_REF });
    expect(await packs.get(`${t}::b1::meta`)).toMatchObject({ createdBy: ERASED_USER_REF });
    expect(await voc.get(`${t}::b1::e-b1`), 'a third party\'s quote is org content and stays').toMatchObject({ createdBy: ERASED_USER_REF, quote: 'It took us a week.' });

    expect(await briefs.get(`${t}::b2`), 'another member is untouched').toMatchObject({ createdBy: OTHER });
    expect(await briefVersions.get(`${t}::b2::v3`)).toMatchObject({ actor: OTHER });
    expect(await voc.get(`${t}::b2::e-b2`)).toMatchObject({ createdBy: OTHER });
  });

  it('a brief of another tenant that names the same id is untouched', async () => {
    const t = tenant();
    const elsewhere = tenant();
    await seedCampaignBrief(elsewhere, SUBJECT, 'x');
    await eraseSubject(t, SUBJECT);
    expect(await briefs.get(`${elsewhere}::x`)).toMatchObject({ createdBy: SUBJECT });
    expect(await briefVersions.get(`${elsewhere}::x::v3`)).toMatchObject({ actor: SUBJECT });
  });
});

describe('a member id on a workspace record is replaced, and the record kept', () => {
  it('connector settings, send policy, campaign version, key policy and the replay attestation', async () => {
    const t = tenant();
    await connectorSettings.put({ key: `${t}::${t}::meta`, tenantId: t, orgId: t, platform: 'meta', syncScope: 'account', adAccountIds: ['act_1'], updatedAt: now(), updatedBy: SUBJECT });
    await connectorSettings.put({ key: `${t}::${t}::google`, tenantId: t, orgId: t, platform: 'google', syncScope: 'dispatched', adAccountIds: [], updatedAt: now(), updatedBy: OTHER });
    await sendPolicies.put({ key: `${t}::${t}`, tenantId: t, orgId: t, windows: { sms: { start: '09:00', end: '20:00' } }, updatedBy: SUBJECT, updatedAt: now() });
    await campaignVersions.put({ versionId: `${t}::c1::v2`, tenantId: t, orgId: t, campaignId: 'c1', version: 2, snapshot: { name: 'Launch' }, actor: SUBJECT, at: now(), seq: 1 });
    await campaignVersions.put({ versionId: `${t}::c1::v3`, tenantId: t, orgId: t, campaignId: 'c1', version: 3, snapshot: { name: 'Launch' }, actor: OTHER, at: now(), seq: 2 });
    await keyPolicies.put({ tenantId: t, disabled: true, maxLifetimeDays: 30, updatedBy: SUBJECT, updatedAt: now() });
    await eligibility.put({ tenantId: t, orgId: t, notHealthOrFinance: true, attestationId: 'att-1', attestedBy: SUBJECT, attestedAt: now() });

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await connectorSettings.get(`${t}::${t}::meta`), 'the sync settings still apply').toMatchObject({ updatedBy: ERASED_USER_REF, syncScope: 'account', adAccountIds: ['act_1'] });
    expect(await connectorSettings.get(`${t}::${t}::google`)).toMatchObject({ updatedBy: OTHER });
    expect(await sendPolicies.get(`${t}::${t}`), 'quiet hours still protect recipients').toMatchObject({ updatedBy: ERASED_USER_REF, windows: { sms: { start: '09:00', end: '20:00' } } });
    expect(await campaignVersions.get(`${t}::c1::v2`)).toMatchObject({ actor: ERASED_USER_REF, version: 2 });
    expect(await campaignVersions.get(`${t}::c1::v3`)).toMatchObject({ actor: OTHER });
    expect(await keyPolicies.get(t), 'the kill switch stays on').toMatchObject({ updatedBy: ERASED_USER_REF, disabled: true, maxLifetimeDays: 30 });
    expect(await eligibility.get(`${t}:${t}`), 'the attestation stays in force').toMatchObject({ attestedBy: ERASED_USER_REF, attestationId: 'att-1', notHealthOrFinance: true });
  });

  it('records of another tenant that name the same id are untouched', async () => {
    const t = tenant();
    const elsewhere = tenant();
    await sendPolicies.put({ key: `${elsewhere}::${elsewhere}`, tenantId: elsewhere, orgId: elsewhere, windows: {}, updatedBy: SUBJECT, updatedAt: now() });
    await keyPolicies.put({ tenantId: elsewhere, updatedBy: SUBJECT, updatedAt: now() });
    await eligibility.put({ tenantId: elsewhere, orgId: elsewhere, notHealthOrFinance: true, attestationId: 'att-x', attestedBy: SUBJECT, attestedAt: now() });
    await eraseSubject(t, SUBJECT);
    expect(await sendPolicies.get(`${elsewhere}::${elsewhere}`)).toMatchObject({ updatedBy: SUBJECT });
    expect(await keyPolicies.get(elsewhere)).toMatchObject({ updatedBy: SUBJECT });
    expect(await eligibility.get(`${elsewhere}:${elsewhere}`)).toMatchObject({ attestedBy: SUBJECT });
  });
});

describe('short-lived rows that name a member are deleted', () => {
  it('a replay viewer\'s playback grants', async () => {
    const t = tenant();
    const grant = (viewer: string): Row => ({ tenantId: t, orgId: t, sessionId: 's1', viewer, grantId: `g-${viewer}`, grantedAt: now(), expiresAt: later() });
    await grants.put(grant(SUBJECT));
    await grants.put(grant(OTHER));

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await grants.get(`${t}:${t}:s1:${SUBJECT}`)).toBeNull();
    expect(await grants.get(`${t}:${t}:s1:${OTHER}`), 'another viewer keeps theirs').not.toBeNull();
  });

  it('the CLI sign-ins a member approved, with their user code; a pending one and another tenant\'s stay', async () => {
    const t = tenant();
    const elsewhere = tenant();
    const login = (loginId: string, extra: Record<string, unknown>): Record<string, unknown> => ({
      loginId, userCode: `UC${loginId}`, label: 'laptop', requestedFrom: '203.0.113.7', status: 'approved', createdAt: now(), expiresAt: later(), ...extra,
    });
    const rows = [
      login(`${t}-mine`, { approvedBy: SUBJECT, tenantId: t, decidedAt: now() }),
      login(`${t}-other`, { approvedBy: OTHER, tenantId: t, decidedAt: now() }),
      login(`${t}-pending`, { status: 'pending' }),
      login(`${elsewhere}-mine`, { approvedBy: SUBJECT, tenantId: elsewhere, decidedAt: now() }),
    ];
    for (const r of rows) {
      await cliLogins.put(r);
      await cliUserCodes.put({ userCode: r.userCode, loginId: r.loginId, expiresAt: later() });
    }

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await cliLogins.get(`${t}-mine`), 'an approved, uncollected sign-in can no longer mint a key').toBeNull();
    expect(await cliUserCodes.get(`UC${t}-mine`)).toBeNull();
    expect(await cliLogins.get(`${t}-other`)).toMatchObject({ approvedBy: OTHER });
    expect(await cliLogins.get(`${t}-pending`)).toMatchObject({ status: 'pending' });
    expect(await cliLogins.get(`${elsewhere}-mine`), 'tenant-scoped').toMatchObject({ approvedBy: SUBJECT });
    expect(await cliUserCodes.get(`UC${elsewhere}-mine`)).not.toBeNull();
  });
});
