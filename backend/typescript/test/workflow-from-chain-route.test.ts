/**
 * Workflow-chain templates — list + "Use template" (ADR 0163 Phase 2).
 *
 * GET /workflow-chains lists installed RFC 0013 chains; POST /workflows/from-chain
 * expands one into a fresh, owned, editable workflow (appears in the caller's
 * tenant-scoped list). Unresolved node typeIds surface as warnings, not failures
 * (R6). Each instantiation mints a distinct workflowId (R2, non-idempotent).
 * The incident block (ADR 0903 D7) and the incompleteNodes block are documented
 * at their describes. The market-intel chain is 5 nodes and requires three
 * params since ADR 1116. The three RFC 0135 internal-chain cases moved to
 * `test/kicktodo/` (ADR 1031 P2) and left this repo with KickTodo (ADR 1031 P3,
 * 96cf0ce053); the route's gallery filter for `internal` chains is grade-code
 * row TST-OBD-1.
 *
 * What turns it red (sabotage-witnessed, /grade-tests wave 122, w122g4-wfc-*):
 * the list's `parameters`, the minted id made deterministic, the ownership
 * record written to another tenant, `nodeCount`, the warnings filter inverted,
 * Path A leaving `{{params.*}}` in node inputs, the 404 for an unknown chain,
 * the `-N` collision name on the list and on the definition, a required-param
 * refusal on the incident chain, the run AI default not filling the minted node,
 * and the incompleteNodes report dropped or always sent.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/index.js';
import { resolveFrozenAiDefault, withRunAiDefault } from '../src/host/runAiDefault.js';

let server: http.Server;
let PORT: number;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = '';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  server = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  PORT = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const url = (p: string) => `http://127.0.0.1:${PORT}/host/openwop-app${p}`;

async function cookie(): Promise<string> {
  const r = await fetch(url('/workflows'));
  return r.headers.get('set-cookie')!.split(';')[0]!;
}

describe('workflow-chain templates (ADR 0163 Phase 2)', () => {
  it('GET /workflow-chains lists the installed market-intel chain', async () => {
    const r = await fetch(url('/workflow-chains'), { headers: { cookie: await cookie() } });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { chains: { chainId: string; label: string; parameters: unknown }[] };
    const mi = body.chains.find((c) => c.chainId === 'market-intel.digest');
    expect(mi, 'market-intel.digest should be installed').toBeTruthy();
    expect(mi!.label).toMatch(/\S/);
    // the param schema, read through: `topic` and (ADR 1116) both contexts are
    // declared and required (pack.json).
    expect(mi!.parameters).toMatchObject({ type: 'object', required: ['topic', 'icpContext', 'productContext'], properties: { topic: { type: 'string' }, icpContext: { type: 'object' }, productContext: { type: 'object' } } });
  });

  it('POST /workflows/from-chain instantiates a fresh owned workflow that appears in the scoped list', async () => {
    const c = await cookie();
    const r = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ chainId: 'market-intel.digest', params: { topic: 'AI ops tooling' } }),
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { workflowId: string; nodeCount: number; warnings?: string[] };
    expect(body.workflowId).toMatch(/^wf\.copy\.market-intel-digest\.[0-9a-f]{16}$/);
    expect(body.nodeCount).toBe(5); // discover, fetch (ADR 1116), voc, score, synthesize
    // the workflow now appears in the caller's tenant-scoped list (a real owned workflow)
    const list = (await (await fetch(url('/workflows'), { headers: { cookie: c } })).json()) as { workflows: { workflowId: string }[] };
    expect(list.workflows.map((w) => w.workflowId)).toContain(body.workflowId);
    // R6 — instantiate SUCCEEDS regardless of node availability (invitation, not
    // breakage); `warnings` is omitted when every typeId resolves (as here, the
    // market-intel node packs are present) or a string[] of unresolved typeIds.
    // (Round 1 asserted `undefined || Array.isArray`, which no response can fail.)
    expect(body.warnings).toBeUndefined();
  });

  it('"Use template = just copy": copies without a form; RFC 0013 Path A freezes params (no residual tokens); unknown chainId → 404', async () => {
    const c = await cookie();
    // No params supplied — the template copies anyway (no up-front form). Under
    // Path A the chain's `{{params.topic}}` is substituted at expansion (empty
    // here, no value/default), NOT left as a run-time token. The persisted
    // definition is portable: no variables[] for the param, zero residual tokens.
    const noParam = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ chainId: 'market-intel.digest', params: {} }),
    });
    expect(noParam.status).toBe(201);
    const { workflowId } = (await noParam.json()) as { workflowId: string };
    const def = (await (await fetch(`http://127.0.0.1:${PORT}/workflows/${workflowId}`, { headers: { cookie: c } })).json()) as { nodes: unknown[]; variables?: { name: string; required?: boolean }[] };
    expect(JSON.stringify(def.nodes)).not.toContain('{{inputs.topic}}');
    expect(JSON.stringify(def.nodes)).not.toContain('{{params.topic}}');
    const unknown = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ chainId: 'nope.missing', params: {} }),
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'not_found', message: 'workflow chain not found', details: { chainId: 'nope.missing' } });
  });

  it('each instantiation mints a distinct workflowId (non-idempotent "use template")', async () => {
    const c = await cookie();
    const mk = async () => ((await (await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ chainId: 'market-intel.digest', params: { topic: 'same topic' } }),
    })).json()) as { workflowId: string }).workflowId;
    const [a, b] = [await mk(), await mk()];
    // Both are real mints (a failed second POST has no id and would also differ).
    expect(a).toMatch(/^wf\.copy\.market-intel-digest\.[0-9a-f]{16}$/);
    expect(b).toMatch(/^wf\.copy\.market-intel-digest\.[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
  });

  it('instantiated workflow takes the template name; a collision appends -N', async () => {
    const c = await cookie();
    // the chain's human label — what "Your workflows" should show (never the id)
    const chains = (await (await fetch(url('/workflow-chains'), { headers: { cookie: c } })).json()) as { chains: { chainId: string; label: string }[] };
    const label = chains.chains.find((x) => x.chainId === 'market-intel.digest')!.label;
    const mk = async () => ((await (await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ chainId: 'market-intel.digest', params: { topic: 't' } }),
    })).json()) as { workflowId: string }).workflowId;
    const id1 = await mk();
    const id2 = await mk();
    const list = (await (await fetch(url('/workflows'), { headers: { cookie: c } })).json()) as { workflows: { workflowId: string; name: string }[] };
    const byId = new Map(list.workflows.map((w) => [w.workflowId, w.name]));
    expect(byId.get(id1)).toBe(label);            // first copy keeps the template name
    expect(byId.get(id2)).toBe(`${label}-2`);     // collision → -2 (not the raw workflowId)
    // the DEFINITION name must match the list name so the builder canvas and the
    // dashboard never disagree (the -N suffix is stamped on the def too)
    const def2 = (await (await fetch(`http://127.0.0.1:${PORT}/workflows/${id2}`, { headers: { cookie: c } })).json()) as { metadata?: { name?: string } };
    expect(def2.metadata?.name).toBe(`${label}-2`);
  });
});

/**
 * §Correction (code-review HIGH #1) — WIRING, not mechanism.
 *
 * The P3 work was unit-tested by calling `expandChain` directly, so nothing
 * noticed the runtime check had been wired to the sub-chain branch only — the
 * branch 2 of 169 chains take, excluding the chain from the production incident.
 * A green suite over the mechanism said nothing about the route. These drive the
 * REAL route, through HTTP, on the branch the incident actually took.
 */
describe('from-chain: a blank copy still mints a RUNNABLE workflow', () => {
  it('copies with blanks (the "just copy" contract) — no refusal', async () => {
    const c = await cookie();
    const r = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      // `exec-ops.daily-briefing` requires `orgId` and takes the NON-sub-chain
      // branch — precisely the path the incident took.
      body: JSON.stringify({ chainId: 'exec-ops.daily-briefing', params: {} }),
    });
    expect(r.status, 'copying a template must not require a form').toBe(201);
    // …and it is a real owned copy, not an empty 201.
    const body = (await r.json()) as { workflowId: string; nodeCount: number };
    expect(body.workflowId).toMatch(/^wf\.copy\.exec-ops-daily-briefing\.[0-9a-f]{16}$/);
    expect(body.nodeCount).toBe(5);
  });

  // Scope note (wave 64): this case reads the MINTED definition over HTTP and
  // applies the run-default fill (`withRunAiDefault`) to it; it does not start
  // a run. It witnesses "the copy pins no vendor + the fill yields a concrete
  // provider" (probe 8fw5g2-wfc-ai-default, witnessed). An end-to-end dispatch
  // would be new coverage, so it is not added here.
  it('THE INCIDENT ASSERTION: a call from the minted AI node dispatches with a concrete provider', async () => {
    const c = await cookie();
    const created = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      body: JSON.stringify({ chainId: 'exec-ops.daily-briefing', params: {} }),
    });
    expect(created.status).toBe(201);
    const { workflowId } = (await created.json()) as { workflowId: string };
    const got = await fetch(`http://127.0.0.1:${PORT}/workflows/${workflowId}`, { headers: { cookie: c } });
    expect(got.ok).toBe(true);
    const def = (await got.json()) as { nodes?: Array<{ typeId: string; config?: Record<string, unknown> }> };
    const ai = (def.nodes ?? []).filter((n) => n.typeId === 'core.ai.chatCompletion');
    expect(ai.length, 'fixture guard: no AI node in the minted definition').toBeGreaterThan(0);
    // ADR 0903 D7 — the copy pins no vendor; the run's AI default, frozen at run
    // start, fills it at the call (D3). Before ADR 0903 an absent provider reached
    // dispatch as `Provider "undefined"`; now it must resolve to a real one.
    const runDefault = await resolveFrozenAiDefault('from-chain-incident');
    expect(runDefault, 'the host catalog offers a default provider').not.toBeNull();
    for (const n of ai) {
      expect(n.config?.provider, 'no vendor is pinned (ADR 0903 D7)').toBeUndefined();
      expect(String(n.config?.model ?? '')).not.toMatch(/undefined|\{\{/);
      const d = withRunAiDefault({ provider: n.config?.provider as string | undefined, model: n.config?.model as string | undefined }, runDefault);
      expect(d.provider).toBe(runDefault!.provider);
      expect(typeof d.model === 'string' && d.model.length > 0).toBe(true);
    }
  });
});

/**
 * §Correction (grade-ux TPI-3 / grade-code MEDIUM-2) — the host must TELL the
 * client what is still missing, and that must be test-pinned at the ROUTE.
 *
 * The host already computed this finding and only `log.warn`ed it, so a template
 * copied with blanks landed in the builder looking complete. Unit-testing the
 * rule said nothing about whether the response carried it — which is the same
 * gap that let the earlier "wired to the wrong branch" defect ship.
 */
describe('from-chain reports what the copy still needs', () => {
  it('returns incompleteNodes for a chain whose required config is blank', async () => {
    const c = await cookie();
    const r = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      // post-purchase-thankyou's email-send requires `from`, which has no default.
      body: JSON.stringify({ chainId: 'commerce.post-purchase-thankyou', params: {} }),
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { incompleteNodes?: Array<{ nodeId: string; typeId: string; missing: string[] }> };
    expect(body.incompleteNodes, 'the copy is incomplete and the response must say so').toBeDefined();
    expect(body.incompleteNodes!.length).toBeGreaterThan(0);
    expect(body.incompleteNodes!.flatMap((n) => n.missing)).toContain('from');
  });

  it('OMITS incompleteNodes when the copy is complete (no false alarm)', async () => {
    const c = await cookie();
    const r = await fetch(url('/workflows/from-chain'), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: c },
      // exec-ops' three readers take `orgId` (supplied here) and its AI node pins
      // no vendor (filled from the run's AI default, ADR 0903 D7), so nothing is missing.
      body: JSON.stringify({ chainId: 'exec-ops.daily-briefing', params: { orgId: 'org-1' } }),
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { workflowId: string; incompleteNodes?: unknown[] };
    // Positive control: a real mint, so the absence below is the report's verdict.
    expect(body.workflowId).toMatch(/^wf\.copy\.exec-ops-daily-briefing\.[0-9a-f]{16}$/);
    expect(body.incompleteNodes).toBeUndefined();
  });
});

describe('OPENWOP_WORKFLOW_CHAIN_CATALOG_PACKS: which host packs the template list offers', () => {
  it('offers only the named packs, and a chain it hides is still instantiable by id', async () => {
    const c = await cookie();
    const all = (await (await fetch(url('/workflow-chains'), { headers: { cookie: c } })).json()) as { chains: { chainId: string; packName: string }[] };
    const mi = all.chains.find((x) => x.chainId === 'market-intel.digest')!;
    const other = all.chains.find((x) => x.packName !== mi.packName && !x.packName.startsWith(mi.packName))!;
    expect(other, 'a chain from another pack').toBeTruthy();
    process.env.OPENWOP_WORKFLOW_CHAIN_CATALOG_PACKS = ` ${mi.packName} , `;
    try {
      const some = (await (await fetch(url('/workflow-chains'), { headers: { cookie: c } })).json()) as { chains: { chainId: string; packName: string }[] };
      expect(some.chains.length).toBeGreaterThan(0);
      expect(some.chains.every((x) => x.packName === mi.packName)).toBe(true);
      expect(some.chains.map((x) => x.chainId)).toContain('market-intel.digest');
      expect(some.chains.map((x) => x.chainId)).not.toContain(other.chainId);
      // Presentational only: the hidden chain still makes a workflow by id.
      const made = await fetch(url('/workflows/from-chain'), { method: 'POST', headers: { cookie: c, 'content-type': 'application/json' }, body: JSON.stringify({ chainId: other.chainId }) });
      expect(made.status).toBe(201);
    } finally {
      delete process.env.OPENWOP_WORKFLOW_CHAIN_CATALOG_PACKS;
    }
    const again = (await (await fetch(url('/workflow-chains'), { headers: { cookie: c } })).json()) as { chains: unknown[] };
    expect(again.chains.length).toBe(all.chains.length);
  });
});

