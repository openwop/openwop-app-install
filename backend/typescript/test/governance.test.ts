/**
 * ADR 0028 — admin governance (ADR 0023 §12 T7):
 *   - policy CRUD on /host/openwop-app/governance/policy, superadmin-gated
 *     (shared host/superadmin.ts gate — a signed-in NON-admin is 403);
 *   - the provider allowlist enforced with ONE predicate at BOTH seams:
 *     connect routes (403) and resolveConnectionCredential — the choke point
 *     every broker consumer (http egress seam, Slack adapter) flows through —
 *     fail-closed null; a policy added after a connection exists wins;
 *   - per-kind action policy at the assistant seams: 'disabled' refuses
 *     enqueue; 'draft-only' records the human decision but dispatches
 *     nothing (audited);
 *   - the audit READ VIEW composes storage.appendAudit rows (no new store).
 *
 * TST-DEF-4 — red when: the superadmin gate is dropped from the policy read, an
 * unknown action kind / negative retention window / non-integer budget is
 * accepted, a legacy dead retention window is advertised or re-persisted, either
 * allowlist seam (connect route, credential resolver) or the shared predicate
 * stops refusing, 'disabled' stops refusing enqueue, a tenant-scoped superadmin
 * sees another tenant's audit rows, or egress hosts stop being normalised and
 * de-duplicated. Every refusal asserts its exact code + message (several share
 * `validation_error`/403). Each case seeds its own state: the governance policy
 * is reset before every case and the audit-view case writes its own row.
 *
 * ADR 0942 D13 (Campaign Studio GOV-01) — the spender rule is off until set; turning it
 * on is refused while nobody holds `host:ads:spend`; changing it keeps the threshold;
 * when on, a decider without the right is refused, an admin is not, and a failed
 * governance read refuses. Red when the spender check is skipped or the 409 is dropped.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { __clearToggleStore } from '../src/host/featureToggles/service.js';
import { __resetConnectionsStore, resolveConnectionCredential } from '../src/features/connections/connectionsService.js';
import { __resetGovernanceStore, setGovernancePolicy } from '../src/host/governanceService.js';
import { __resetAssistantStore } from '../src/features/assistant/assistantService.js';
import { getPendingAction } from '../src/host/actionQueue/store.js';
import { enqueueActionWithApproval, decideActionViaApproval, contentHashOf } from '../src/host/actionQueue/approval.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import { assertApprovalEligibility } from '../src/host/approvalService.js';
import type { PendingApproval } from '../src/host/approvalService.js';
import { actor } from './helpers/deciderIdentity.js';

/** ADR 1035 — these cases test selection, not a destination: a host-fixed egress. */
const FIXED = { fixedEndpoint: 'test: selection only' } as const;

let BASE: string;
const TOKEN = 'dev-token';
const TENANT = 'default';

let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await __clearToggleStore();
  await __resetConnectionsStore();
  await __resetGovernanceStore();
  await __resetAssistantStore();
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  // Connections is toggle-less (permanent admin surface, ADR 0024 § Correction).
  // `assistant` graduated off its toggle (no `toggleDefault`, ADR 0024 §
  // Correction), so there is nothing to enable. This setup used to PUT one and
  // wrote an orphan row that gated nothing; ADR 0819 makes that PUT a 404.
});
beforeEach(async () => {
  await __resetGovernanceStore();
});
afterAll(async () => {
  delete process.env.OPENWOP_TEST_AUTH_ENABLED;
  await new Promise<void>((res) => server.close(() => res()));
});

/** Extract the `__session` cookie across however many Set-Cookie headers the
 *  login response carries. The login flow sets TWO `__session` cookies (the
 *  anon bootstrap first, then the user session) — take the LAST, which is
 *  what a browser would retain. */
function sessionCookieOf(res: Response): string {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const all: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  let found = '';
  for (const sc of all) {
    const m = /(__session=[^;]+)/.exec(sc);
    if (m) found = m[1]!;
  }
  return found;
}

const SUPERADMIN_ONLY = 'Governance administration requires a superadmin principal.';

/** The exact refusal: status + envelope code + message. */
function refused(r: { status: number; body: unknown }, status: number, error: string, message: string): void {
  expect(r.status).toBe(status);
  expect(r.body).toMatchObject({ error, message });
}
/** A cookie-auth (non-bearer) request, parsed for `refused`. */
async function asCookie(path: string, cookie: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { cookie, 'content-type': 'application/json' } });
  return { status: res.status, body: await res.json().catch(() => undefined) };
}

async function jf<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...((init.headers as Record<string, string>) ?? {}) },
  });
  const raw = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  return { status: res.status, body: raw as T };
}

describe('policy administration', () => {
  it('superadmin can read defaults and upsert; validation rejects unknown kinds; a signed-in non-admin is 403', async () => {
    const empty = await jf<{ policy: { tenantId: string }; defaults: Record<string, unknown> }>('/host/openwop-app/governance/policy');
    expect(empty.status).toBe(200);
    expect(empty.body.defaults.actionPolicy).toBe('approval-required');

    const bad = await jf('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ actionPolicy: { 'rm.rf': 'disabled' } }),
    });
    refused(bad, 400, 'validation_error', "Unknown action kind 'rm.rf'.");

    const put = await jf<{ policy: { providerAllowlist: string[] } }>('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ providerAllowlist: ['google'], actionPolicy: { 'email.send': 'draft-only' } }),
    });
    expect(put.status).toBe(200);
    expect(put.body.policy.providerAllowlist).toEqual(['google']);

    // A real signed-in user without superadmin standing: fail closed.
    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'gov-nonadmin@example.com' }),
    });
    expect(login.status).toBe(201);
    const cookie = sessionCookieOf(login);
    expect(cookie).toBeTruthy();
    refused(await asCookie('/host/openwop-app/governance/policy', cookie), 403, 'forbidden', SUPERADMIN_ONLY);
  });

  it('GOV-2: the admin route persists the retention windows the sweep enforces, and rejects a negative window', async () => {
    // The sweep daemon enforces `confidentialPiiDays` / `internalDays`; before GOV-2 the
    // route dropped them, so they could never be set via the API. Assert they round-trip.
    const put = await jf<{ policy: { retention?: { confidentialPiiDays?: number; internalDays?: number } } }>(
      '/host/openwop-app/governance/policy',
      { method: 'PUT', body: JSON.stringify({ retention: { confidentialPiiDays: 365, internalDays: 90 } }) },
    );
    expect(put.status).toBe(200);
    expect(put.body.policy.retention).toMatchObject({ confidentialPiiDays: 365, internalDays: 90 });

    const got = await jf<{ policy: { retention?: { confidentialPiiDays?: number } } }>('/host/openwop-app/governance/policy');
    expect(got.body.policy.retention?.confidentialPiiDays).toBe(365);

    // A negative window would push the sweep's cutoff into the future and purge everything.
    const bad = await jf('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ retention: { confidentialPiiDays: -1 } }),
    });
    refused(bad, 400, 'validation_error', '`retention.confidentialPiiDays` MUST be a non-negative number of days.');

    await __resetGovernanceStore();
  });

  it('COS-2: a LEGACY row carrying a dead retention window still round-trips GET → edit → PUT', async () => {
    // The regression this exists to prevent. COS-2 removed `assistantGraphDays`
    // / `sourceDerivedDays` (declared, settable, read by nothing) and left them
    // on already-persisted rows. Refusing them on the way in — the first attempt
    // — made GET → edit → PUT hard-400 on every such tenant, blocking EVERY
    // OTHER governance change until an operator hand-stripped a field the API
    // itself had just handed them.
    await __resetGovernanceStore();
    // Seed a legacy row THROUGH THE SERVICE (the route can no longer create
    // one), which is exactly the shape a pre-COS-2 tenant has on disk.
    // A non-literal object: the dead key rides through without a cast, exactly as
    // an old row would (excess-property checks apply to literals only).
    const legacyRetention = { confidentialPiiDays: 365, assistantGraphDays: 30 };
    await setGovernancePolicy(TENANT, { retention: legacyRetention }, 'seed');

    type P = { policy: { retention?: Record<string, unknown>; providerAllowlist?: string[] }; warnings?: string[] };
    const got = await jf<P>('/host/openwop-app/governance/policy');
    expect(got.status).toBe(200);
    // The dead window is not advertised back — a control that does nothing must
    // not look like one that does.
    expect(got.body.policy.retention?.assistantGraphDays).toBeUndefined();
    expect(got.body.policy.retention?.confidentialPiiDays).toBe(365);
    expect(got.body.warnings?.join(' '), 'the operator must learn WHY it vanished').toMatch(/assistantGraphDays/);

    // …and a client that DOES echo the legacy field back (a script holding an
    // older GET) still gets its unrelated edit applied.
    const put = await jf<P>('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({
        providerAllowlist: ['openai'],
        retention: { confidentialPiiDays: 365, assistantGraphDays: 30 },
      }),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.policy.providerAllowlist, 'the OTHER edit must land').toEqual(['openai']);
    expect(put.body.policy.retention?.assistantGraphDays, 'the dead window must not be re-persisted').toBeUndefined();
    expect(put.body.policy.retention?.confidentialPiiDays).toBe(365);
    expect(put.body.warnings?.join(' ')).toMatch(/confidentialPiiDays/);

    await __resetGovernanceStore();
  });

  it('BRAND-CODE-6: the admin route persists the tenant-default brandCompliance policy (set → get), and rejects a bad blockPublish', async () => {
    await __resetGovernanceStore();
    type P = { policy: { brandCompliance?: { blockPublish?: string; blockThreshold?: number; defaultBrandId?: string } } };
    const put = await jf<P>('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ brandCompliance: { blockPublish: 'threshold', blockThreshold: 70, defaultBrandId: 'brand-1' } }),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.policy.brandCompliance).toMatchObject({ blockPublish: 'threshold', blockThreshold: 70, defaultBrandId: 'brand-1' });

    const got = await jf<P>('/host/openwop-app/governance/policy');
    expect(got.body.policy.brandCompliance).toMatchObject({ blockPublish: 'threshold', blockThreshold: 70, defaultBrandId: 'brand-1' });

    // An invalid blockPublish is rejected.
    const bad = await jf('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ brandCompliance: { blockPublish: 'nonsense' } }),
    });
    refused(bad, 400, 'validation_error', '`brandCompliance.blockPublish` MUST be one of "off" | "critical" | "threshold".');

    // `null` clears it.
    const cleared = await jf<P>('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ brandCompliance: null }),
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.policy.brandCompliance).toBeUndefined();

    await __resetGovernanceStore();
  });

  it('BRAND-CODE-6: the sibling media-budget + byok-chat-budget PUTs PRESERVE a set brandCompliance (cross-route read-modify-write)', async () => {
    await __resetGovernanceStore();
    type P = { policy: { brandCompliance?: { blockPublish?: string; defaultBrandId?: string } } };
    // Seed the tenant-default brand policy via the main policy PUT.
    await jf('/host/openwop-app/governance/policy', {
      method: 'PUT',
      body: JSON.stringify({ brandCompliance: { blockPublish: 'critical', defaultBrandId: 'brand-1' } }),
    });
    // A media-budget PUT must not wipe it (its own read-modify-write path).
    await jf('/host/openwop-app/governance/media-budget', { method: 'PUT', body: JSON.stringify({ ttsChars: 12 }) });
    const afterMedia = await jf<P>('/host/openwop-app/governance/policy');
    expect(afterMedia.body.policy.brandCompliance).toMatchObject({ blockPublish: 'critical', defaultBrandId: 'brand-1' });
    // Nor a byok-chat-budget PUT.
    await jf('/host/openwop-app/governance/byok-chat-budget', { method: 'PUT', body: JSON.stringify({ dailyTokenCap: 1000 }) });
    const afterByok = await jf<P>('/host/openwop-app/governance/policy');
    expect(afterByok.body.policy.brandCompliance).toMatchObject({ blockPublish: 'critical', defaultBrandId: 'brand-1' });

    await __resetGovernanceStore();
  });
});

describe('media-budget readout (ADR 0106 Phase 3)', () => {
  it('superadmin reads configured budgets + usage; a signed-in non-admin is 403', async () => {
    process.env.OPENWOP_MEDIA_DAILY_TTS_CHARS = '100000';
    try {
      const r = await jf<{ date: string; budgets: { ttsChars: number; sttBytes: number }; usage: { ttsChars: number; sttBytes: number } }>(
        '/host/openwop-app/governance/media-budget',
      );
      expect(r.status).toBe(200);
      expect(r.body.budgets.ttsChars).toBe(100000);
      expect(r.body.budgets.sttBytes).toBe(0); // unset ⇒ uncapped
      expect(r.body.usage).toEqual({ ttsChars: 0, sttBytes: 0, images: 0, video: 0 }); // ADR 0411 P2 — video unit
      expect(r.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    } finally {
      delete process.env.OPENWOP_MEDIA_DAILY_TTS_CHARS;
    }

    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'media-nonadmin@example.com' }),
    });
    const cookie = sessionCookieOf(login);
    refused(await asCookie('/host/openwop-app/governance/media-budget', cookie), 403, 'forbidden', SUPERADMIN_ONLY);
  });
});

describe('media-budget editable override (ADR 0106)', () => {
  type Budget = { override: { ttsChars?: number; sttBytes?: number } | null; budgets: { ttsChars: number; sttBytes: number }; envDefaults?: { ttsChars: number; sttBytes: number } };

  it('superadmin sets a per-org override; GET reflects it as the effective cap', async () => {
    await __resetGovernanceStore();
    const put = await jf<Budget>('/host/openwop-app/governance/media-budget', {
      method: 'PUT', body: JSON.stringify({ ttsChars: 4242, sttBytes: 0 }),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.override).toEqual({ ttsChars: 4242, sttBytes: 0 });
    const get = await jf<Budget>('/host/openwop-app/governance/media-budget');
    expect(get.body.budgets.ttsChars).toBe(4242); // effective = override
    expect(get.body.budgets.sttBytes).toBe(0);     // 0 = uncapped for this org
    expect(get.body.override).toEqual({ ttsChars: 4242, sttBytes: 0 });
    await __resetGovernanceStore();
  });

  it('ADR 0411 P2 — a video-generation override (videoJobs) roundtrips (previously unsettable: resolveBudget read the key with no route writer)', async () => {
    await __resetGovernanceStore();
    const put = await jf<{ status: number; override: { videoJobs?: number } | null; budgets: { video: number } }>('/host/openwop-app/governance/media-budget', {
      method: 'PUT', body: JSON.stringify({ videoJobs: 25 }),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.override).toEqual({ videoJobs: 25 });
    expect(put.body.budgets.video).toBe(25); // effective = override
    const get = await jf<{ budgets: { video: number }; override: { videoJobs?: number } | null }>('/host/openwop-app/governance/media-budget');
    expect(get.body.budgets.video).toBe(25);
    expect(get.body.override?.videoJobs).toBe(25);
    await __resetGovernanceStore();
  });

  it('read-modify-write preserves OTHER policy fields (does not wipe the provider allowlist)', async () => {
    await __resetGovernanceStore();
    // set a provider allowlist via the policy route first
    await jf('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ providerAllowlist: ['github'] }) });
    // then set the media budget — must NOT drop the allowlist
    await jf('/host/openwop-app/governance/media-budget', { method: 'PUT', body: JSON.stringify({ ttsChars: 10 }) });
    const policy = await jf<{ policy: { providerAllowlist?: string[]; mediaBudget?: { ttsChars?: number } } }>('/host/openwop-app/governance/policy');
    expect(policy.body.policy.providerAllowlist).toEqual(['github']); // preserved
    expect(policy.body.policy.mediaBudget?.ttsChars).toBe(10);
    await __resetGovernanceStore();
  });

  it('ADR 0942 D13: the spender rule is off by default, refused while nobody holds the right, and keeps the threshold', async () => {
    const read = async () => (await jf<{ policy: { adSpend?: { approvalThresholdMinor?: number; requireSpender?: boolean } } }>('/host/openwop-app/governance/policy')).body.policy.adSpend;
    expect((await read())?.requireSpender).toBeUndefined();
    await jf('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ adSpend: { approvalThresholdMinor: 50000 } }) });
    const lone = await jf<{ error?: string; details?: { reason?: string } }>('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ adSpend: { requireSpender: true } }) });
    // This tenant has no members yet, so nobody holds host:ads:spend.
    expect(lone.status).toBe(409);
    expect(lone.body).toMatchObject({ error: 'conflict', details: { reason: 'no_spender' } });
    expect((await read())?.requireSpender).toBeUndefined();
    const org = await createOrg({ tenantId: TENANT, createdBy: 'oidc:gov-spender-owner', name: 'Spend Co', ownerSubject: 'oidc:gov-spender-owner' });
    await createMember({ tenantId: TENANT, orgId: org.orgId, subject: 'oidc:gov-spender-admin', displayName: 'Ada', roles: ['admin'] });
    expect((await jf('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ adSpend: { requireSpender: true } }) })).status).toBe(200);
    expect(await read()).toEqual({ approvalThresholdMinor: 50000, requireSpender: true }); // threshold kept
    await jf('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ adSpend: { approvalThresholdMinor: 70000 } }) });
    expect(await read()).toEqual({ approvalThresholdMinor: 70000, requireSpender: true }); // switch kept
    await jf('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ adSpend: { requireSpender: false } }) });
    expect(await read()).toEqual({ approvalThresholdMinor: 70000 });
  });

  it('ADR 0942 D13: with the rule on, deciding ad spend needs the spender right on the row\'s org', async () => {
    const org = await createOrg({ tenantId: TENANT, createdBy: 'oidc:gov-sp2-owner', name: 'Spend Two', ownerSubject: 'oidc:gov-sp2-owner' });
    await createMember({ tenantId: TENANT, orgId: org.orgId, subject: 'oidc:gov-sp2-editor', displayName: 'Ed', roles: ['editor'] });
    await createMember({ tenantId: TENANT, orgId: org.orgId, subject: 'oidc:gov-sp2-admin', displayName: 'Ad', roles: ['admin'] });
    const row = { approvalId: 'appr-sp2', tenantId: TENANT, kind: 'campaign-spend', orgId: org.orgId, status: 'pending' } as unknown as PendingApproval;
    // Off: nobody is asked for the right.
    await expect(assertApprovalEligibility(TENANT, actor('oidc:gov-sp2-editor'), row, { outcome: 'approved' })).resolves.toBeUndefined();
    await setGovernancePolicy(TENANT, { adSpend: { requireSpender: true } });
    await expect(assertApprovalEligibility(TENANT, actor('oidc:gov-sp2-editor'), row, { outcome: 'approved' })).rejects.toMatchObject({ code: 'forbidden_scope', details: { reason: 'spender_required', requiredScope: 'host:ads:spend' } });
    await expect(assertApprovalEligibility(TENANT, undefined, row, { outcome: 'approved' })).rejects.toMatchObject({ details: { reason: 'spender_required' } });
    await expect(assertApprovalEligibility(TENANT, actor('oidc:gov-sp2-admin'), row, { outcome: 'approved' })).resolves.toBeUndefined();
  });

  it('rejects a negative budget (400) and a non-admin (403)', async () => {
    const bad = await jf('/host/openwop-app/governance/media-budget', { method: 'PUT', body: JSON.stringify({ ttsChars: -1 }) });
    refused(bad, 400, 'validation_error', '`ttsChars` MUST be null or a non-negative number.');

    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'media-put-nonadmin@example.com' }),
    });
    const cookie = sessionCookieOf(login);
    refused(await asCookie('/host/openwop-app/governance/media-budget', cookie, { method: 'PUT', body: JSON.stringify({ ttsChars: 5 }) }), 403, 'forbidden', SUPERADMIN_ONLY);
  });
});

describe('byok-chat-budget editable override (ADR 0178)', () => {
  type ByokBudget = {
    override: { dailyTokenCap?: number; softWarningPct?: number } | null;
    budget: { dailyTokenCap: number; softWarningPct: number };
    envDefaults?: { dailyTokenCap: number };
  };

  it('superadmin sets a per-org override; GET reflects it as the effective cap + threshold', async () => {
    await __resetGovernanceStore();
    const put = await jf<ByokBudget>('/host/openwop-app/governance/byok-chat-budget', {
      method: 'PUT', body: JSON.stringify({ dailyTokenCap: 50000, softWarningPct: 75 }),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.override).toEqual({ dailyTokenCap: 50000, softWarningPct: 75 });
    expect(put.body.budget).toEqual({ dailyTokenCap: 50000, softWarningPct: 75 });

    const get = await jf<ByokBudget & { date: string }>('/host/openwop-app/governance/byok-chat-budget');
    expect(get.body.budget.dailyTokenCap).toBe(50000); // effective = override
    expect(get.body.budget.softWarningPct).toBe(75);
    expect(get.body.override).toEqual({ dailyTokenCap: 50000, softWarningPct: 75 });
    await __resetGovernanceStore();
  });

  it('read-modify-write preserves OTHER policy fields (mediaBudget + retention)', async () => {
    await __resetGovernanceStore();
    // seed retention first (the policy PUT), then mediaBudget (its PUT preserves
    // retention) — so both are present before the byok PUT runs.
    await jf('/host/openwop-app/governance/policy', { method: 'PUT', body: JSON.stringify({ retention: { internalDays: 30 } }) });
    await jf('/host/openwop-app/governance/media-budget', { method: 'PUT', body: JSON.stringify({ ttsChars: 321 }) });
    // set the byok budget — must NOT drop mediaBudget or retention
    await jf('/host/openwop-app/governance/byok-chat-budget', { method: 'PUT', body: JSON.stringify({ dailyTokenCap: 7 }) });
    const policy = await jf<{ policy: { mediaBudget?: { ttsChars?: number }; retention?: { internalDays?: number }; byokChatBudget?: { dailyTokenCap?: number } } }>('/host/openwop-app/governance/policy');
    expect(policy.body.policy.mediaBudget?.ttsChars).toBe(321);      // preserved
    expect(policy.body.policy.retention?.internalDays).toBe(30);      // preserved
    expect(policy.body.policy.byokChatBudget?.dailyTokenCap).toBe(7);
    await __resetGovernanceStore();
  });

  it('rejects a non-integer/negative cap and an out-of-range pct (400) and a non-admin (403)', async () => {
    const CAP = '`dailyTokenCap` MUST be null or a non-negative integer.';
    refused(await jf('/host/openwop-app/governance/byok-chat-budget', { method: 'PUT', body: JSON.stringify({ dailyTokenCap: -1 }) }), 400, 'validation_error', CAP);
    refused(await jf('/host/openwop-app/governance/byok-chat-budget', { method: 'PUT', body: JSON.stringify({ dailyTokenCap: 1.5 }) }), 400, 'validation_error', CAP);
    refused(await jf('/host/openwop-app/governance/byok-chat-budget', { method: 'PUT', body: JSON.stringify({ softWarningPct: 150 }) }), 400, 'validation_error', '`softWarningPct` MUST be null or a number in [0, 100].');

    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'byok-put-nonadmin@example.com' }),
    });
    const cookie = sessionCookieOf(login);
    refused(await asCookie('/host/openwop-app/governance/byok-chat-budget', cookie, { method: 'PUT', body: JSON.stringify({ dailyTokenCap: 5 }) }), 403, 'forbidden', SUPERADMIN_ONLY);
    await __resetGovernanceStore();
  });
});

describe('provider allowlist — one predicate, both seams', () => {
  it('connect route 403s a non-allowlisted provider; the resolver withholds an EXISTING one (fail closed)', async () => {
    // Create a servicenow workspace connection while no policy restricts.
    const created = await jf<{ connectionId: string }>('/host/openwop-app/connections', {
      method: 'POST',
      body: JSON.stringify({ provider: 'servicenow', kind: 'api_key', secret: 'sn-key-1234567', scope: 'workspace' }),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    await setGovernancePolicy(TENANT, { providerAllowlist: ['google'] }, 'test-admin');

    // Seam 1 — connect route refuses new non-allowlisted connections.
    const refusedZoom = await jf('/host/openwop-app/connections', {
      method: 'POST',
      body: JSON.stringify({ provider: 'zoom', kind: 'bearer', secret: 'z-token-1234567', scope: 'workspace' }),
    });
    refused(refusedZoom, 403, 'forbidden', "Provider 'zoom' is not on this workspace's allowlist.");

    // Seam 2 — the broker's resolve choke point (which the http egress seam
    // and the Slack adapter both flow through) withholds the EXISTING
    // servicenow connection: a policy added later still wins; fail closed.
    expect(await resolveConnectionCredential({ egress: FIXED,  tenantId: TENANT, provider: 'servicenow' })).toBeNull();
    await setGovernancePolicy(TENANT, { providerAllowlist: ['google', 'servicenow'] }, 'test-admin');
    expect(await resolveConnectionCredential({ egress: FIXED,  tenantId: TENANT, provider: 'servicenow' })).not.toBeNull();

    await __resetGovernanceStore();
  });
});

describe('per-kind action policy at the assistant seams', () => {
  it("'disabled' refuses enqueue; 'draft-only' records the decision but dispatches nothing (audited)", async () => {
    await setGovernancePolicy(TENANT, {
      actionPolicy: { 'email.send': 'disabled', 'calendar.invite': 'draft-only' },
    }, 'test-admin');

    await expect(
      enqueueActionWithApproval(TENANT, { kind: 'email.send', payload: {}, draft: 'never drafted' }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const action = await enqueueActionWithApproval(TENANT, {
      kind: 'calendar.invite',
      payload: { event: { summary: 'Q3 review' } },
      draft: 'Invite: Q3 review',
    });
    const decided = await decideActionViaApproval(TENANT, action.approvalId!, 'approved', { expectedContentHash: contentHashOf(action), decidedByUserId: 'u-admin' });
    expect(decided?.changed).toBe(true);
    const row = await getPendingAction(TENANT, action.actionId);
    // COS-8: `draft-only` is a non-`approval-required` policy that suppresses the
    // send, so the honest terminal status is `suppressed`, not a misleading
    // `approved` (which would imply a send happened + inflate approvalRate). The
    // human's decision is recorded in the audit asserted below, not in the status.
    expect(row?.status).toBe('suppressed'); // decision recorded (audit below)…
    expect(row?.executionRunId).toBeUndefined(); // …nothing dispatched

    const audit = await __hostExtStorage()!.listAudit({ actionPrefix: 'assistant.action.execution_policy_skipped' });
    expect(audit.some((r) => r.resource === `assistant-action:${action.actionId}`)).toBe(true);

    await __resetGovernanceStore();
  });

  it('the audit read view serves assistant rows to the admin', async () => {
    // Seed this case's OWN row — never rely on an earlier case's audit trail.
    await __hostExtStorage()!.appendAudit({
      timestamp: new Date().toISOString(),
      action: 'assistant.action.approved',
      resource: 'assistant-action:audit-view-own-row',
      payload: { approvalId: 'audit-view', tenantId: TENANT },
    });
    const res = await jf<{ items: Array<{ action: string; resource?: string }> }>('/host/openwop-app/governance/audit?actionPrefix=assistant.');
    expect(res.status).toBe(200);
    expect(res.body.items.find((i) => i.resource === 'assistant-action:audit-view-own-row')?.action).toBe('assistant.action.approved');
    expect(res.body.items.every((i) => i.action.startsWith('assistant.'))).toBe(true);
  });

  it('a workspace admin who is not a superadmin is refused the audit log (ADR 1236 O3)', async () => {
    const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'gov-firm-admin@example.com', tenantId: 'tenant-firm-admin' }),
    });
    expect(login.status).toBe(201);
    const r = await fetch(`${BASE}/host/openwop-app/governance/audit`, { headers: { cookie: sessionCookieOf(login) } });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { message?: string }).message).toContain('requires a superadmin principal');
  });

  it('a TENANT-SCOPED superadmin sees only its own tenant\'s audit rows (wildcard sees all)', async () => {
    const storage = __hostExtStorage()!;
    await storage.appendAudit({
      timestamp: new Date().toISOString(),
      action: 'assistant.action.approved',
      resource: 'assistant-action:other-tenant-row',
      payload: { approvalId: 'x', tenantId: 'tenant-b' },
    });

    // Wildcard bearer admin: unfiltered.
    const all = await jf<{ items: Array<{ payload?: { tenantId?: string } }> }>('/host/openwop-app/governance/audit?actionPrefix=assistant.');
    expect(all.body.items.some((i) => i.payload?.tenantId === 'tenant-b')).toBe(true);

    // Tenant-scoped superadmin (OPENWOP_SUPERADMIN_TENANTS, the documented
    // prod mechanism) via a real session: only rows stamped with THEIR
    // tenant; foreign + unstamped rows withheld (fail closed).
    const ADMIN_TENANT = 'tenant-scoped-admin';
    await storage.appendAudit({
      timestamp: new Date().toISOString(),
      action: 'assistant.action.rejected',
      resource: 'assistant-action:own-tenant-row',
      payload: { approvalId: 'y', tenantId: ADMIN_TENANT },
    });
    process.env.OPENWOP_SUPERADMIN_TENANTS = ADMIN_TENANT;
    try {
      const login = await fetch(`${BASE}/host/openwop-app/test/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'gov-tenant-admin@example.com', tenantId: ADMIN_TENANT }),
      });
      expect(login.status).toBe(201);
      const cookie = sessionCookieOf(login);
      expect(cookie).toBeTruthy();
      const scoped = await fetch(`${BASE}/host/openwop-app/governance/audit?actionPrefix=assistant.`, { headers: { cookie } });
      expect(scoped.status).toBe(200);
      const body = (await scoped.json()) as { items: Array<{ payload?: { tenantId?: string } }> };
      expect(body.items.length).toBeGreaterThan(0);
      expect(body.items.every((i) => i.payload?.tenantId === ADMIN_TENANT)).toBe(true);
    } finally {
      delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    }
  });
});

describe('scheduler job metadata trust boundary (confused-deputy fix)', () => {
  it('strips spoofed actingUserId + attribution keys and stamps the authenticated principal', async () => {
    type Job = { jobId: string; metadata?: Record<string, unknown> };
    const created = await jf<{ job?: Job } & Partial<Job>>(
      '/host/openwop-app/scheduler/jobs',
      {
        method: 'POST',
        body: JSON.stringify({
          cronExpr: '0 9 * * *',
          workflowId: 'conformance-noop',
          metadata: {
            actingUserId: 'victim-user', // spoof attempt — must be overridden
            heartbeat: { rosterId: 'fake-roster' }, // attribution spoof — must be stripped
            schedule: { jobId: 'fake' }, // reserved — must be stripped
            note: 'legit free-form key survives',
          },
        }),
      },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const job = created.body.job ?? created.body;
    expect(job.metadata?.actingUserId).toBeTruthy();
    expect(job.metadata?.actingUserId).not.toBe('victim-user');
    expect(job.metadata?.heartbeat).toBeUndefined();
    expect(job.metadata?.schedule).toBeUndefined();
    expect(job.metadata?.note).toBe('legit free-form key survives');
  });
});

describe('egress firewall rules (ADR 0187)', () => {
  it('superadmin reads default off, upserts allow/deny rules (normalized), and validates', async () => {
    const empty = await jf<{ mode: string; hosts: string[] }>('/host/openwop-app/governance/egress-rules');
    expect(empty.status).toBe(200);
    expect(empty.body.mode).toBe('off');
    expect(empty.body.hosts).toEqual([]);

    const put = await jf<{ mode: string; hosts: string[] }>('/host/openwop-app/governance/egress-rules', {
      method: 'PUT',
      // Case/whitespace/trailing-dot variants of ONE host, so de-dup is exercised.
      body: JSON.stringify({ mode: 'allowlist', hosts: ['  API.Example.com ', 'example.com', 'api.example.com.'] }),
    });
    expect(put.status).toBe(200);
    expect(put.body.mode).toBe('allowlist');
    expect(put.body.hosts).toEqual(['api.example.com', 'example.com']); // normalized + de-duped

    const get = await jf<{ mode: string; hosts: string[] }>('/host/openwop-app/governance/egress-rules');
    expect(get.body).toMatchObject({ mode: 'allowlist', hosts: ['api.example.com', 'example.com'] });

    refused(await jf('/host/openwop-app/governance/egress-rules', { method: 'PUT', body: JSON.stringify({ mode: 'nope', hosts: [] }) }), 400, 'validation_error', '`mode` MUST be one of "off" | "allowlist" | "denylist".');
    refused(await jf('/host/openwop-app/governance/egress-rules', { method: 'PUT', body: JSON.stringify({ mode: 'off', hosts: 'x' }) }), 400, 'validation_error', '`hosts` MUST be an array of strings.');
    // Leave the default `off` for any later case or file run.
    expect((await jf('/host/openwop-app/governance/egress-rules', { method: 'PUT', body: JSON.stringify({ mode: 'off', hosts: [] }) })).status).toBe(200);
  });
});
