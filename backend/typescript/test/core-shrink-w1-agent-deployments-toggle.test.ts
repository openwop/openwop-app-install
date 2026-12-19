/**
 * Core-shrink Wave 1 (ADR 1241; ADR 1106 addendum 2026-12-11) — the
 * `agent-deployments` toggle is the WORKSPACE switch, driven through a real boot.
 *
 * Each refusal has a positive control on the same tenant (default ON, then back
 * ON), so no case passes for the wrong reason, and the default case proves the
 * stock distribution is unchanged.
 *
 * Breaks if:
 *  - a route stops honouring the toggle (v2 list, the policy route), or the
 *    toggle check moves ahead of the advertisement check (an unadvertised host
 *    must still answer the facet 404, not the toggle 404);
 *  - a channel-bound node still resolves a channel for a workspace whose toggle
 *    is off (it must fail closed, as on a host without the feature);
 *  - an unpinned agent keeps being served from its deployment rows for a
 *    workspace whose toggle is off (it must run its head, as without the feature).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import type { StoredDeployment } from '../src/features/agent-deployments/types.js';

const TENANT = 'w1-agentdeploy-t';
const KEY = 'w1-agentdeploy-key-0123456789abcdef';
const CHANNEL_AGENT = 'core.conformance.channel-agent';
const FIXTURE = 'conformance-agent-channel-dispatch';
const DEP = `/agents/${CHANNEL_AGENT}/deployments`;
const POLICY = `/host/openwop-app/agent-deployments/${CHANNEL_AGENT}/policy`;
const SERVED_AGENT = 'acme.agents.w1-served';
let server: http.Server;
let ORIGIN = '';

interface Res { status: number; body: { details?: Record<string, unknown>; runId?: string; status?: string; events?: unknown[] } }

async function call(method: string, path: string, body?: unknown): Promise<Res> {
  const res = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'openwop-version': '2' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) as Res['body'] : {} };
}

async function setToggle(status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault('agent-deployments');
  if (!d) throw new Error('agent-deployments registered no toggle default');
  await saveConfig({ ...d, tenantOverrides: { [TENANT]: { status } } }, 'test');
}

async function runFixture(): Promise<{ status: string; events: string }> {
  const c = await call('POST', '/runs', { workflowId: FIXTURE });
  expect([201, 202], JSON.stringify(c.body)).toContain(c.status);
  const runId = String(c.body.runId);
  const status = await vi.waitFor(async () => {
    const r = await call('GET', `/runs/${encodeURIComponent(runId)}`);
    const s = String(r.body.status ?? '');
    if (!['completed', 'failed', 'cancelled'].includes(s)) throw new Error(`run ${runId} never settled (at '${s}')`);
    return s;
  }, { timeout: 10_000, interval: 25 });
  const ev = await call('GET', `/runs/${encodeURIComponent(runId)}/events/poll?fromSeq=-1&limit=1000`);
  return { status, events: JSON.stringify(ev.body.events ?? []) };
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AGENT_DEPLOYMENT = 'on';
  process.env.OPENWOP_CONFORMANCE_EVAL_FIXTURES = 'true';
  process.env.OPENWOP_API_KEYS = `${KEY}:${TENANT}`;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { ORIGIN = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
}, 60_000);
afterAll(async () => {
  delete process.env.OPENWOP_AGENT_DEPLOYMENT;
  delete process.env.OPENWOP_CONFORMANCE_EVAL_FIXTURES;
  delete process.env.OPENWOP_AGENT_VERSIONS;
  await setToggle('on');
  await new Promise<void>((res) => server.close(() => res()));
});

describe('core-shrink W1 — the routes honour the workspace toggle', () => {
  it('default ON serves; OFF answers 404 naming the feature on both route families; ON again serves', async () => {
    expect((await call('GET', DEP)).status, 'default distribution: unchanged').toBe(200);
    expect((await call('GET', POLICY)).status).toBe(200);
    await setToggle('off');
    try {
      for (const path of [DEP, POLICY]) {
        const r = await call('GET', path);
        expect(r.status, path).toBe(404);
        expect(r.body.details, path).toEqual({ feature: 'agent-deployments' });
      }
      const t = await call('POST', DEP, { version: '1.0.0', transition: 'promote' });
      expect(t.status, 'a transition is refused before any scope or body check').toBe(404);
    } finally {
      await setToggle('on');
    }
    expect((await call('GET', DEP)).status).toBe(200);
  });

  it('the advertisement is checked first: an unadvertised host answers the facet 404 even with the toggle off', async () => {
    process.env.OPENWOP_AGENT_DEPLOYMENT = 'off';
    await setToggle('off');
    try {
      const r = await call('GET', DEP);
      expect(r.status).toBe(404);
      expect(r.body.details).toEqual({ family: 'agents', facet: 'deployment' });
    } finally {
      process.env.OPENWOP_AGENT_DEPLOYMENT = 'on';
      await setToggle('on');
    }
  });
});

describe('core-shrink W1 — the executor lanes honour the workspace toggle', () => {
  it('a channel-bound node resolves while ON and fails closed (channel_not_advertised) while OFF', async () => {
    const on = await runFixture();
    expect(on.status, on.events).toBe('completed');
    await setToggle('off');
    try {
      const off = await runFixture();
      expect(off.status).toBe('failed');
      expect(off.events).toContain('channel_not_advertised');
    } finally {
      await setToggle('on');
    }
    expect((await runFixture()).status).toBe('completed');
  });

  it('an unpinned agent is served from its rows while ON, and runs its head while OFF', async () => {
    const { DurableCollection } = await import('../src/host/hostExtPersistence.js');
    const { servingVersion } = await import('../src/host/agentServing.js');
    const rows = new DurableCollection<StoredDeployment>('agent-deployments', (r) => `${r.tenant}::${r.agentId}::${r.version}`, undefined, (r) => r.tenant);
    const now = new Date().toISOString();
    await rows.put({ tenant: TENANT, agentId: SERVED_AGENT, version: '1.0.0', state: 'active', channels: ['stable'], activatedAt: now, revision: 1, updatedAt: now });
    process.env.OPENWOP_AGENT_VERSIONS = 'on';
    try {
      expect(await servingVersion(TENANT, SERVED_AGENT, 'k')).toBe('1.0.0');
      await setToggle('off');
      try {
        expect(await servingVersion(TENANT, SERVED_AGENT, 'k')).toBeUndefined();
      } finally {
        await setToggle('on');
      }
      expect(await servingVersion(TENANT, SERVED_AGENT, 'k')).toBe('1.0.0');
    } finally {
      delete process.env.OPENWOP_AGENT_VERSIONS;
    }
  });
});
