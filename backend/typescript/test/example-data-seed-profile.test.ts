/**
 * Demo-seed → agentProfile persistence (ADR 0031 §1c / T1.2).
 *
 * The seed path now writes a rich `agentProfile` (ADR 0031) for every demo
 * persona that authors one in `exampleAgents.json`, keyed by the new member's
 * `rosterId`. Coverage:
 *
 *  1. A first seed persists each persona's profile; it is retrievable via
 *     `GET /host/openwop-app/agents/:rosterId/profile` with the authored
 *     governance fields and the autonomy `level` DERIVED from `specLevel`,
 *     consistent with the roster member's own `autonomyLevel`.
 *  2. A silent re-seed does NOT duplicate (the profile key is the rosterId) —
 *     the same single profile round-trips unchanged.
 *  3. `heal: true` BACKFILLS a profile that went missing (a tenant seeded
 *     before this feature), while a silent re-seed does NOT (heal-gated,
 *     mirroring board/schedule heal semantics).
 *
 * Fixed-`default`-tenant posture (cookies disabled), same device the
 * demo-seed dedup/cascade test uses. Every case starts from a CLEARED agents
 * step followed by an explicit heal, so the ten personas are always created
 * through the create path (`createSeededRosterMember` → `seedAgentProfile`) and
 * the file passes in any order.
 *
 * Case 3 asserts the AUTHORED governance fields (`permissions`, `metrics`), not
 * just a 200: the heal's depth seed (`seedAgentDepth` → knowledge binding) also
 * writes a MINIMAL profile for the persona, so "a profile exists" alone held
 * even with the backfill removed (round-1 probe w70g2-sp-backfill was vacuous).
 *
 * Tracker: TST-DBA-4. Red when: the create path skips `seedAgentProfile`, the
 * heal backfill is removed, or the silent path behaves as heal (probes
 * w70g2-sp-create, -sp-backfill-r2, -sp-silent-heal).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { __resetAgentProfileStore } from '../src/host/agentProfileService.js';
import { listAllTenantCollections } from '../src/features/kb/kbService.js';

let server: http.Server;
let BASE: string;
const TOKEN = 'dev-token';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true'; // single fixed 'default' tenant
  const app = await createApp({
    port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false,
  });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});

afterAll(async () => {
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  await new Promise<void>((res) => server.close(() => res()));
});

interface RosterEntry { rosterId: string; persona: string; roleKey?: string; autonomyLevel?: 'auto' | 'guided' | 'review' }
interface ProfileResp {
  profileId: string;
  roleKey: string;
  autonomy: { level: 'auto' | 'guided' | 'review'; specLevel: string; withinPolicyActions?: string[] };
  permissions?: { read: string[]; write: string[]; never: string[] };
  hitl?: string[];
  requiredConnections?: string[];
  metrics?: string[];
  createdAt: string;
  updatedAt: string;
}

async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  return { status: res.status, body: (text.length ? JSON.parse(text) : null) as T };
}
const seed = (body: { heal?: boolean } = {}): Promise<{ status: number; body: { seeded: boolean } }> =>
  api('/host/openwop-app/example-data/seed', { method: 'POST', body: JSON.stringify({ ...body, expectedTenantId: 'default' }) });
const clearAgents = (): Promise<{ status: number; body: unknown }> =>
  api('/host/openwop-app/example-data/clear', { method: 'POST', body: JSON.stringify({ steps: ['agents'], expectedTenantId: 'default' }) });
const roster = async (): Promise<RosterEntry[]> => (await api<{ roster: RosterEntry[] }>('/host/openwop-app/roster')).body.roster;
const profileOf = (rosterId: string): Promise<{ status: number; body: ProfileResp }> =>
  api(`/host/openwop-app/agents/${encodeURIComponent(rosterId)}/profile`);

/** A roster entry by role, asserted present. */
function byRole(entries: RosterEntry[], roleKey: string): RosterEntry {
  const e = entries.find((x) => x.roleKey === roleKey);
  expect(e, `seeded persona with roleKey ${roleKey}`).toBeDefined();
  if (!e) throw new Error('unreachable');
  return e;
}

describe('demo-seed → agentProfile persistence (ADR 0031 §1c)', () => {
  beforeEach(async () => {
    // Fresh personas through the CREATE path: clear removes them (and their
    // profiles, via the roster cascade); heal re-creates every missing persona.
    expect((await clearAgents()).status).toBe(200);
    expect((await roster()).length).toBe(0);
    expect((await seed({ heal: true })).body.seeded).toBe(true);
  });

  it('persists a retrievable profile per seeded persona, level derived from specLevel', async () => {
    const entries = await roster();
    expect(entries.length).toBe(10); // 8 twins + Iris + Executive Operations (ADR 0032)

    // Every seeded persona has a profile (all ten author one).
    for (const e of entries) {
      const { status, body } = await profileOf(e.rosterId);
      expect(status).toBe(200);
      expect(body.profileId).toBe(e.rosterId);        // keyed by rosterId
      expect(body.roleKey).toBe(e.roleKey);           // single-sourced from the SeedAgent
      // The enforced roster level the profile carries matches the member's own
      // autonomy (undefined roster level == 'auto').
      expect(body.autonomy.level).toBe(e.autonomyLevel ?? 'auto');
    }

    // Spot-check a `recommend` twin (Sales Execution → derived review) survived.
    const salesProfile = (await profileOf(byRole(entries, 'sales-execution').rosterId)).body;
    expect(salesProfile.autonomy.specLevel).toBe('recommend');
    expect(salesProfile.autonomy.level).toBe('review');
    expect(salesProfile.permissions?.never).toContain('email.send');
    expect(salesProfile.requiredConnections).toContain('google');

    // And a within-policy twin (IT Service Desk → derived guided) keeps its allowlist.
    const itProfile = (await profileOf(byRole(entries, 'it-service-desk').rosterId)).body;
    expect(itProfile.autonomy.specLevel).toBe('execute-with-approval');
    expect(itProfile.autonomy.level).toBe('guided');
    expect(itProfile.autonomy.withinPolicyActions).toContain('ticket.tag');
  });

  it('clearing the agents and loading them again reuses their knowledge collections, not a copy each time', async () => {
    // beforeEach already ran one clear + heal seed; run two more. Deleting an agent
    // keeps its collections, and the seed used to mint a new set on every reload:
    // four copies of each on a live workspace (2026-12-23).
    for (let i = 0; i < 2; i += 1) {
      expect((await clearAgents()).status).toBe(200);
      expect((await seed({ heal: true })).body.seeded).toBe(true);
    }
    const named = (await listAllTenantCollections('default')).filter((c) => c.name === 'Exec Operating Cadence');
    expect(named).toHaveLength(1);
    expect(named[0]!.documentCount).toBeGreaterThan(0);
    // And the reloaded agent is bound to it, so its chat can still read it.
    const iris = byRole(await roster(), 'chief-of-staff');
    const kb = await api<{ collections: Array<{ collectionId: string }> }>(`/host/openwop-app/agents/${encodeURIComponent(iris.rosterId)}/knowledge`);
    expect(kb.body.collections.map((c) => c.collectionId)).toContain(named[0]!.collectionId);
  });

  it('silent re-seed does not duplicate — one profile per rosterId, unchanged', async () => {
    const before = await roster();
    const sales = byRole(before, 'sales-execution');
    const first = (await profileOf(sales.rosterId)).body;

    expect((await seed()).body.seeded).toBe(false); // already initialized → no-op
    const after = await roster();
    expect(after.length).toBe(before.length);       // no duplicate personas

    const second = (await profileOf(sales.rosterId)).body;
    expect(second.profileId).toBe(first.profileId);
    expect(second.createdAt).toBe(first.createdAt);  // same row, not re-created
  });

  it('heal:true backfills a missing profile; a silent re-seed does not', async () => {
    const entries = await roster();
    const iris = byRole(entries, 'chief-of-staff');
    expect((await profileOf(iris.rosterId)).status).toBe(200);

    // Simulate a tenant seeded before this feature: roster exists, profiles gone.
    await __resetAgentProfileStore();
    expect((await profileOf(iris.rosterId)).status).toBe(404);

    // Silent re-seed must NOT backfill (deletions/absence are respected).
    expect((await seed()).body.seeded).toBe(false);
    expect((await profileOf(iris.rosterId)).status).toBe(404);

    // Explicit heal restores every missing profile.
    const healed = await seed({ heal: true });
    expect(healed.status).toBe(200);
    const restored = await profileOf(iris.rosterId);
    expect(restored.status).toBe(200);
    expect(restored.body.profileId).toBe(iris.rosterId);
    expect(restored.body.autonomy.level).toBe('review'); // recommend → review
    // The AUTHORED profile came back, not the depth seed's minimal one
    // (values from seed-data/exampleAgents.json, chief-of-staff).
    expect(restored.body.permissions?.never).toEqual(['message.broadcast', 'decision.finalize']);
    expect(restored.body.metrics).toEqual(['memos_drafted', 'blockers_surfaced']);
  });

  it('loading demo data again keeps the settings of a renamed demo agent', async () => {
    const sales = byRole(await roster(), 'sales-execution');
    const rename = (persona: string) => api(`/host/openwop-app/roster/${encodeURIComponent(sales.rosterId)}`, { method: 'PATCH', body: JSON.stringify({ persona }) });
    expect((await rename('My Seller')).status).toBe(200);
    try {
      const put = await api(`/host/openwop-app/agents/${encodeURIComponent(sales.rosterId)}/profile`, {
        method: 'PUT', body: JSON.stringify({ roleKey: 'sales-execution', permissions: { read: [], write: [], never: ['wf.mine'] }, autonomy: { specLevel: 'recommend' } }),
      });
      expect(put.status).toBe(200);
      expect((await seed({ heal: true })).status).toBe(200);
      expect((await profileOf(sales.rosterId)).body.permissions).toEqual({ read: [], write: [], never: ['wf.mine'] });
    } finally {
      await rename(sales.persona); // the shared clear finds demo agents by name
    }
  });
});
