import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WopError } from '@openwop/openwop';
import { config, setCurrentIdToken } from '../config.js';

/**
 * ADR 0647 — the SPA's protocol clients speak major 2, and this file is the
 * only place that is asserted ON THE WIRE.
 *
 * 22 of the 24 test files around these clients `vi.mock` the client module, so
 * a change of protocol major, path space, or id shape is invisible to every one
 * of them (a peer host migrated v1→v2 and "passed 1503 tests without being
 * exercised once"). This file stubs `globalThis.fetch` and reads back the URL,
 * the headers and the body the client actually sent — the same discipline the
 * backend applies to its own negotiator.
 *
 * It also pins the discovery read (major 2, through `capabilitiesV2Adapter`),
 * the debug bundle's host-extension twin, and the agent-management surface
 * that moved from the
 * `/v1/host/sample/*` seam address (404 in production) to the product one.
 */

type Call = { url: string; init: RequestInit | undefined };
const calls: Call[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}
function headerOf(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}
/** Every stub answers the tenant lookup (`me/workspaces` → active tenant
 *  `default`) so a bind can resolve; the route under test handles the rest. */
function stub(route: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, init });
    if (url.includes('/me/workspaces')) return json({ workspaces: [], active: 'default', personal: 'default' });
    return route(url, init);
  });
}
const last = (): Call => calls[calls.length - 1]!;
/** Poll a predicate instead of resolving from inside a stream callback —
 *  a throw inside `onClose` is swallowed by the reconnect loop and reads as a
 *  5 s timeout, which is exactly how the first version of these legs failed. */
async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
}
const BARE = '8f2f3fcf-8cf9-4dd4-84b9-e3f18ef43cc5';
const BOUND = `default/${BARE}`;
/** How the bound id travels in a path: the SDK `encodeURIComponent`s it. */
// RFC 0184 / ADR 0726 — the PATH form is the `~`-projection (survives the Firebase `/api` rewrite that decodes `%2F`).
const ENC = BOUND.replace('/', '~2F');

beforeEach(() => { calls.length = 0; config.authMode = 'bearer'; setCurrentIdToken(null); });
afterEach(() => { vi.restoreAllMocks(); });

describe('runs — major 2 on the wire, bare ids in the app', () => {
  it('createRun: unversioned /runs, OpenWOP-Version: 2.0, and the tenant-bound id comes back bare', async () => {
    stub(() => json({ runId: BOUND, status: 'running' }, 201));
    const { createRun } = await import('../runsClient.js');
    const res = await createRun({ workflowId: 'wf', inputs: {} });
    expect(new URL(last().url).pathname).toBe('/runs');
    expect(last().url).not.toContain('/v1/');
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
    expect(res.runId).toBe(BARE);
  });

  it('getRun: the {runId} path parameter is TENANT-BOUND and ~-projected (identity.md §5, RFC 0184); the response is unbound', async () => {
    stub(() => json({ runId: BOUND, workflowId: 'wf', status: 'completed', parentRunId: BOUND }));
    const { getRun } = await import('../runsClient.js');
    const snap = await getRun(BARE);
    const run = calls.find((c) => c.url.includes('/runs/'))!;
    expect(new URL(run.url).pathname).toBe(`/runs/${ENC}`);
    expect(run.url).toContain('~2F');
    expect(run.url, 'the percent form is decoded by the /api rewrite — never send it').not.toContain('%2F');
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
    expect(snap.runId).toBe(BARE);
    expect(snap.parentRunId).toBe(BARE);
  });

  it('pollEvents: the v1 cursor name at the app boundary becomes afterSequence on the wire; event ids are unbound', async () => {
    stub(() => json({ runId: BOUND, events: [{ eventId: 'e1', runId: BOUND, type: 'node.completed', payload: {}, timestamp: 't', sequence: 8, schemaVersion: 3 }], lastSequence: 8, status: 'running', isTerminal: false }));
    const { pollEvents } = await import('../runsClient.js');
    const page = await pollEvents(BARE, 7);
    const u = new URL(calls.find((c) => c.url.includes('/events/poll'))!.url);
    expect(u.pathname).toBe(`/runs/${ENC}/events/poll`);
    expect(u.searchParams.get('afterSequence')).toBe('7');
    expect(u.searchParams.get('lastSequence')).toBeNull();
    expect(page.events[0]!.runId).toBe(BARE);
  });

  it('pollEvents: a RENAMED wire type arrives in the SPA\'s v1 dialect (the fixture above used an unrenamed type and could not see this)', async () => {
    stub(() => json({ runId: BOUND, events: [
      { eventId: 'e1', runId: BOUND, type: 'agent.tool-called', payload: {}, timestamp: 't', sequence: 8, schemaVersion: 3 },
      { eventId: 'e2', runId: BOUND, type: 'agent.reasoning-delta', payload: {}, timestamp: 't', sequence: 9, schemaVersion: 3 },
      { eventId: 'e3', runId: BOUND, type: 'node.completed', payload: {}, timestamp: 't', sequence: 10, schemaVersion: 3 },
    ], lastSequence: 10, status: 'running', isTerminal: false }));
    const { pollEvents } = await import('../runsClient.js');
    const page = await pollEvents(BARE, 7);
    expect(page.events.map((e) => e.type)).toEqual(['agent.toolCalled', 'agent.reasoning.delta', 'node.completed']);
    expect(page.events.every((e) => e.runId === BARE)).toBe(true);
  });
});

describe('pollEvents with a page size (the SDK method takes none)', () => {
  it('sends `limit` on the same major-2 read, and the events come back translated and unbound', async () => {
    stub(() => json({ runId: BOUND, events: [{ eventId: 'e1', runId: BOUND, type: 'agent.tool-called', payload: {}, timestamp: 't', sequence: 8, schemaVersion: 3 }], lastSequence: 8, status: 'running', isTerminal: false }));
    const { pollEvents } = await import('../runsClient.js');
    const page = await pollEvents(BARE, 7, 1000);
    const call = calls.find((c) => c.url.includes('/events/poll'))!;
    const u = new URL(call.url);
    expect(u.pathname).toBe(`/runs/${ENC}/events/poll`);
    expect(Object.fromEntries(u.searchParams)).toEqual({ afterSequence: '7', limit: '1000' });
    expect(headerOf(call.init, 'OpenWOP-Version')).toBe('2.0');
    expect(page.events[0]).toMatchObject({ runId: BARE, type: 'agent.toolCalled' });
  });

  it('a refusal keeps its code: the chat tells a dead run by it', async () => {
    stub(() => json({ error: 'run_not_found', message: 'no such run' }, 404));
    const { pollEvents } = await import('../runsClient.js');
    const err: unknown = await pollEvents(BARE, 0, 1000).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(WopError);
    expect(err).toMatchObject({ status: 404, envelope: { error: 'run_not_found' } });
  });
});

describe('identity.md §5 on the request side', () => {
  it('never puts a BARE run id in a major-2 path — every /runs/{runId} request carries tenant~2Fopaque', async () => {
    stub(() => json({ runId: BOUND, workflowId: 'wf', status: 'completed' }));
    const { getRun, cancelRun } = await import('../runsClient.js');
    await getRun(BARE);
    await cancelRun(BARE);
    const v2 = calls.filter((c) => new URL(c.url).pathname.startsWith('/runs/'));
    expect(v2.length).toBeGreaterThan(0);
    for (const c of v2) {
      expect(new URL(c.url).pathname, c.url).not.toContain(`/runs/${BARE}`);
      expect(new URL(c.url).pathname, c.url).toContain(`/runs/${ENC}`);
    }
  });
});

describe('discovery — read at major 2, restated in the v1 shape the consumers read', () => {
  // HISTORY. C.3 moved this read to v2 with the consumers still reading v1
  // paths and shipped five silent UI regressions; it was reverted and this
  // block inverted to pin major 1. It is inverted forward again because the
  // shape difference now has ONE owner (`capabilitiesV2Adapter.ts`), gated by
  // the backend's `discovery-v2-adapter-parity.test.ts` against both served
  // documents. The inversion is kept rather than deleted: this is where the
  // claim is checked either way.
  it('getCapabilities reads the major-2 document — asserted on the REQUEST, because the cache would hide it', async () => {
    stub(() => json({ prompts: {}, extensions: { 'openwop-app.host': { demoMode: true } } }));
    const { getCapabilities, clearCapabilitiesCache } = await import('../runsClient.js');
    clearCapabilitiesCache();
    await getCapabilities();
    expect(new URL(last().url).pathname).toBe('/.well-known/openwop');
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
  });

  it('the v1-shaped fields the SPA actually reads come out of a v2 document', async () => {
    // A regression here is the shape of the five silent failures: the read
    // succeeds, the field is undefined, and the feature renders nothing.
    stub(() => json({
      extensions: {
        'openwop-app.host': { demoMode: true },
        'openwop-app.host-surfaces': { surfaces: [{ name: 'host.cache', supported: true, implementation: 'in-memory' }] },
      },
      prompts: { status: 'experimental', since: '2.0' },
      auth: { lanes: [{ lane: 'saml' }, { lane: 'api-key' }] },
    }));
    const { getCapabilities, clearCapabilitiesCache } = await import('../runsClient.js');
    clearCapabilitiesCache();
    const caps = await getCapabilities() as {
      demoMode?: boolean;
      auth?: { profiles?: string[] };
      capabilities?: { hostSurfaces?: unknown[]; prompts?: { supported?: boolean; status?: unknown } };
    };
    expect(caps.demoMode, 'demoMode gates the BYOK try-it-free affordance').toBe(true);
    expect(caps.capabilities?.hostSurfaces, 'hostSurfaces gates the in-memory disclosure banner').toHaveLength(1);
    expect(caps.capabilities?.prompts?.supported, 'a present v2 family is restated as supported').toBe(true);
    expect(caps.capabilities?.prompts?.status, 'v2 family metadata is stripped').toBeUndefined();
    expect(caps.auth?.profiles, 'a lane maps back to the profile it honours; api-key maps to none').toEqual(['openwop-auth-saml']);
  });

  it('getDebugBundle hits the HOST-EXTENSION twin — the address that survives v1 retirement', async () => {
    // C.1 is NOT reverted: this operation has no v2 path in the manifest, the
    // twin is verified, and it is the one read that genuinely moved.
    stub(() => json({ runId: BARE, events: [] }));
    const { getDebugBundle } = await import('../runsClient.js');
    await getDebugBundle(BARE);
    expect(new URL(last().url).pathname).toBe(`/host/openwop-app/runs/${BARE}/debug-bundle`);
  });
});

describe('ADR 0730 C.4 — the last SPA reads that spoke v1 protocol', () => {
  // Four modules each held their own `fetch(baseUrl + "/v1/workflows/" + id)`
  // and one held `/v1/runs/{id}`; the prompt library held `/v1/prompts`. They
  // now share one major-2 owner each. These legs assert the ADDRESS and the
  // VERSION, because a wrapper that reached the same data over the old wire
  // would pass every other test in the suite.
  it('getWorkflowDefinitionRaw: unversioned /workflows/{id} at major 2', async () => {
    stub(() => json({ workflowId: 'wf-1', nodes: [], variables: [{ name: 'topic', required: true }] }));
    const { getWorkflowDefinitionRaw } = await import('../workflowsClient.js');
    await getWorkflowDefinitionRaw('wf-1');
    expect(new URL(last().url).pathname).toBe('/workflows/wf-1');
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
  });

  it('a not-found yields null — every caller degrades to a reduced UI, none of them wants a throw', async () => {
    stub(() => json({ error: 'not_found', message: 'no such workflow' }, 404));
    const { getWorkflowDefinitionRaw } = await import('../workflowsClient.js');
    await expect(getWorkflowDefinitionRaw('gone')).resolves.toBeNull();
  });

  it('a 500 THROWS the SDK WopError with status 500 — this is the leg that keeps the helper honest', async () => {
    // A swallow-everything helper would return null here, and
    // `getWorkflowRunInputs` would report "this workflow declares no inputs"
    // for a workflow that declares several. The run would then launch with an
    // empty variable bag instead of refusing, which is a wrong ANSWER rather
    // than a visible failure. Null must mean absent, never unreadable.
    stub(() => new Response('boom', { status: 500 }));
    const { getWorkflowDefinitionRaw } = await import('../workflowsClient.js');
    const err = await getWorkflowDefinitionRaw('wf-1').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(WopError);
    expect((err as WopError).status).toBe(500);
  });

  it('getWorkflowRunInputs reads variables off that same major-2 read', async () => {
    stub(() => json({ workflowId: 'wf-1', variables: [{ name: 'topic', required: true }] }));
    const { getWorkflowRunInputs } = await import('../../workflows/workflowsClient.js');
    await expect(getWorkflowRunInputs('wf-1')).resolves.toEqual([{ name: 'topic', required: true }]);
    expect(new URL(last().url).pathname).toBe('/workflows/wf-1');
  });

  it('the walkthrough run snapshot is TENANT-BOUND — a bare id does not address a major-2 run', async () => {
    stub(() => json({ runId: BOUND, status: 'waiting_for_input' }));
    const { getRun } = await import('../runsClient.js');
    await getRun(BARE);
    expect(new URL(last().url).pathname).toBe(`/runs/${ENC}`);
  });

  it('the prompt library reads unversioned /prompts at major 2', async () => {
    // Both caches are memoized for the page lifetime, so the stub below is
    // invisible without clearing them. `vi.resetModules()` LOOKS like the fix
    // and is not: it hands the fresh graph its own `config` module, so the
    // `config.authMode` a later test sets lands on an instance nothing reads,
    // and the cookie-mode SSE test fails several blocks away.
    const { clearCapabilitiesCache } = await import('../runsClient.js');
    const { clearPromptsSupportCache } = await import('../../prompts/promptsClient.js');
    clearCapabilitiesCache();
    clearPromptsSupportCache();
    // The support GATE reads discovery (major 2, adapted), and the prompts READ
    // is a major-2 call on the unversioned path. At major 2 a present `prompts`
    // family IS the claim.
    stub((url) => (url.includes('/.well-known/openwop')
      ? json({ prompts: {} })
      : json({ items: [{ templateId: 'p1', kind: 'system' }] })));
    const { listPrompts } = await import('../../prompts/promptsClient.js');
    await listPrompts({ kind: 'system' });
    const read = calls.find((c) => new URL(c.url).pathname === '/prompts');
    expect(read, 'the list read must be the unversioned major-2 path').toBeTruthy();
    expect(new URL(read!.url).searchParams.get('kind'), 'the filter survives the move off the hand-built query string').toBe('system');
    expect(headerOf(read!.init, 'OpenWOP-Version')).toBe('2.0');
  });
});

describe('agent management — the product surface, never the sample seam', () => {
  it('createUserAgent POSTs /host/openwop-app/agents', async () => {
    stub(() => json({ agentId: 'user.x', persona: 'x', label: 'x', modelClass: 'chat', packName: 'user:t', packVersion: '0', toolAllowlist: [] }, 201));
    const { createUserAgent } = await import('../agentsClient.js');
    const rec = await createUserAgent({ persona: 'x', modelClass: 'chat', systemPrompt: 'hi' });
    expect(new URL(last().url).pathname).toBe('/host/openwop-app/agents');
    expect(last().init?.method).toBe('POST');
    expect(last().url).not.toContain('host/sample');
    expect(rec.agentId).toBe('user.x');
  });

  it('deleteUserAgent: 204 → true, 404 → false, anything else THROWS (a 403 is not "already gone")', async () => {
    const { deleteUserAgent } = await import('../agentsClient.js');
    stub(() => new Response(null, { status: 204 }));
    expect(await deleteUserAgent('user.x')).toBe(true);
    expect(new URL(last().url).pathname).toBe('/host/openwop-app/agents/user.x');
    stub(() => json({ error: 'not_found', message: 'no' }, 404));
    expect(await deleteUserAgent('user.x')).toBe(false);
    stub(() => json({ error: 'forbidden', message: 'no' }, 403));
    await expect(deleteUserAgent('user.x')).rejects.toMatchObject({ status: 403 });
  });

  it('listAvailableAgentPacks: a 404 THROWS instead of rendering as an empty catalogue', async () => {
    const { listAvailableAgentPacks } = await import('../agentsClient.js');
    stub(() => json({ packs: [{ name: 'core.openwop.agents.x', version: '1.0.0', personas: ['a'], installed: false }], total: 1, canInstall: true }));
    const ok = await listAvailableAgentPacks();
    expect(new URL(last().url).pathname).toBe('/host/openwop-app/registry/agent-packs');
    expect(ok.packs).toHaveLength(1);
    expect(ok.canInstall).toBe(true);
    stub(() => json({ error: 'not_found', message: 'no' }, 404));
    await expect(listAvailableAgentPacks()).rejects.toMatchObject({ status: 404 });
  });

  it('installAgentPack POSTs /host/openwop-app/registry/agent-packs/install', async () => {
    stub(() => json({ name: 'core.openwop.agents.x', version: '1.0.0', installed: true, alreadyInstalled: false }));
    const { installAgentPack } = await import('../agentsClient.js');
    await installAgentPack('core.openwop.agents.x', '1.0.0');
    expect(new URL(last().url).pathname).toBe('/host/openwop-app/registry/agent-packs/install');
    expect(JSON.parse(String(last().init?.body))).toEqual({ name: 'core.openwop.agents.x', version: '1.0.0' });
  });
});

describe('SSE — one transport, major 2, this app\'s auth', () => {
  function sse(frames: string): Response {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode(frames)); c.close(); } });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  const FRAME = `event: node.completed\ndata: ${JSON.stringify({ eventId: 'e1', runId: BOUND, type: 'node.completed', payload: {}, timestamp: 't', sequence: 1, schemaVersion: 3 })}\n\n`;
  // ADR 0897 — a stream ends the subscription only on the terminal event.
  const TERMINAL = `id: 9\nevent: run.completed\ndata: ${JSON.stringify({ eventId: 'e9', runId: BOUND, type: 'run.completed', payload: {}, timestamp: 't', sequence: 9, schemaVersion: 3 })}\n\n`;

  it('bearer mode: GET /runs/{id}/events with OpenWOP-Version: 2.0 and text/event-stream; the event id is unbound', async () => {
    stub(() => sse(FRAME + TERMINAL));
    const { subscribeToRun } = await import('../streamsClient.js');
    const got: string[] = [];
    let closed = false;
    const sub = subscribeToRun(BARE, { onEvent: (ev) => { got.push(ev.runId); }, onClose: () => { closed = true; } });
    await waitFor(() => closed);
    sub.close();
    expect(closed).toBe(true);
    const call = calls.find((c) => c.url.includes('/events') && !c.url.includes('/token'))!;
    const u = new URL(call.url);
    expect(u.pathname).toBe(`/runs/${ENC}/events`);
    expect(call.url).not.toContain('/v1/');
    expect(headerOf(call.init, 'OpenWOP-Version')).toBe('2.0');
    expect(headerOf(call.init, 'Accept')).toBe('text/event-stream');
    expect(headerOf(call.init, 'authorization')).toMatch(/^Bearer /);
    expect(u.searchParams.get('streamToken')).toBeNull();
    // ADR 0975 D5 — a SAME-origin bearer stream never mints one either (the
    // stub would answer a mint with a non-JSON body, so the URL check alone
    // cannot see a mint that was attempted).
    expect(calls.some((c) => c.url.includes('/events/token')), 'a same-origin bearer stream mints no token').toBe(false);
    expect(got).toEqual([BARE, BARE]);
    expect(u.searchParams.get('resumable'), 'ADR 0897 / RFC 0247 — this reader opts in to a bounded close').toBe('true');
  });

  it('a RENAMED wire type on the stream reaches onEvent in the SPA\'s v1 dialect', async () => {
    const renamed = `event: agent.tool-called\ndata: ${JSON.stringify({ eventId: 'e2', runId: BOUND, type: 'agent.tool-called', payload: {}, timestamp: 't', sequence: 2, schemaVersion: 3 })}\n\n`;
    stub(() => sse(FRAME + renamed + TERMINAL));
    const { subscribeToRun } = await import('../streamsClient.js');
    const types: string[] = [];
    let closed = false;
    const sub = subscribeToRun(BARE, { onEvent: (ev) => { types.push(ev.type); }, onClose: () => { closed = true; } });
    await waitFor(() => closed);
    sub.close();
    expect(closed, 'the stream settled (not a waitFor timeout)').toBe(true);
    expect(types).toEqual(['node.completed', 'agent.toolCalled', 'run.completed']);
  });

  it('cookie mode: no bearer, so a run-scoped streamToken minted from the VENDOR token route (ADR 0654) rides the stream URL', async () => {
    config.authMode = 'cookie';
    stub((url) => url.includes('/events/token') ? json({ streamToken: 'tok-1' }) : sse(FRAME + TERMINAL));
    const { subscribeToRun } = await import('../streamsClient.js');
    let closed = false;
    const sub = subscribeToRun(BARE, { onEvent: () => {}, onClose: () => { closed = true; } });
    await waitFor(() => closed);
    sub.close();
    expect(closed).toBe(true);
    const token = calls.find((c) => c.url.includes('/events/token'))!;
    expect(new URL(token.url).pathname).toBe(`/host/openwop-app/runs/${BARE}/events/token`); // ADR 0654: vendor namespace, not /v1
    const stream = calls.find((c) => c.url.includes('/events') && !c.url.includes('/token'))!;
    const u = new URL(stream.url);
    expect(u.pathname).toBe(`/runs/${ENC}/events`);
    expect(u.searchParams.get('streamToken')).toBe('tok-1');
    expect(headerOf(stream.init, 'authorization')).toBeNull();
    expect(stream.init?.credentials).toBe('include');
  });

  // ADR 0975 D5 — on production the SSE base is the direct *.run.app URL while
  // the API is same-origin /api. A bearer alone resolves the caller's PERSONAL
  // tenant there, so a run in a workspace they switched into was refused
  // 403 id_tenant_mismatch on every reconnect (kicktodo.com, 2026-10-25). The
  // stream now also carries a token minted where the cookie (and the active
  // workspace) IS sent. Red when the cross-origin arm is removed.
  it('bearer mode on a CROSS-ORIGIN stream base still carries a same-origin-minted streamToken', async () => {
    const saved = config.sseBaseUrl;
    config.sseBaseUrl = 'https://backend-abc123-uc.a.run.app';
    try {
      stub((url) => url.includes('/events/token') ? json({ streamToken: 'tok-x' }) : sse(FRAME + TERMINAL));
      const { subscribeToRun } = await import('../streamsClient.js');
      let closed = false;
      const sub = subscribeToRun(BARE, { onEvent: () => {}, onClose: () => { closed = true; } });
      await waitFor(() => closed);
      sub.close();
      expect(closed, 'the stream settled (not a waitFor timeout)').toBe(true);
      const token = calls.find((c) => c.url.includes('/events/token'))!;
      const minted = new URL(token.url, 'http://localhost');
      expect(minted.origin, 'minted on the API base, where the cookie is sent').toBe(new URL(config.baseUrl, 'http://localhost').origin);
      expect(minted.origin).not.toBe('https://backend-abc123-uc.a.run.app');
      expect(minted.pathname).toBe(`/host/openwop-app/runs/${BARE}/events/token`);
      const stream = calls.find((c) => c.url.includes('/events') && !c.url.includes('/token'))!;
      const u = new URL(stream.url);
      expect(u.origin).toBe('https://backend-abc123-uc.a.run.app');
      expect(u.searchParams.get('streamToken')).toBe('tok-x');
      // "still": the token rides BESIDE the bearer, it does not replace it.
      expect(headerOf(stream.init, 'authorization')).toMatch(/^Bearer /);
    } finally {
      config.sseBaseUrl = saved;
    }
  });

  // ADR 0897 / RFC 0247 — the host may end an opted-in stream before the run
  // ends. The reader resumes from the last sequence it saw, and only the
  // terminal event ends the subscription.
  it('a clean close without the terminal event resumes with Last-Event-ID, and the terminal event ends it', async () => {
    let opened = 0;
    stub(() => { opened += 1; return sse(opened === 1 ? FRAME : TERMINAL); });
    const { subscribeToRun } = await import('../streamsClient.js');
    const seqs: number[] = [];
    let closed = false;
    const sub = subscribeToRun(BARE, { onEvent: (ev) => { seqs.push(ev.sequence); }, onClose: () => { closed = true; } });
    await waitFor(() => closed, 5000);
    sub.close();
    expect(closed, 'the stream settled (not a waitFor timeout)').toBe(true);
    expect(seqs).toEqual([1, 9]);
    const streams = calls.filter((c) => c.url.includes('/events') && !c.url.includes('/token'));
    expect(streams).toHaveLength(2);
    expect(headerOf(streams[0]!.init, 'Last-Event-ID')).toBeNull();
    expect(headerOf(streams[1]!.init, 'Last-Event-ID')).toBe('1');
    expect(new URL(streams[1]!.url).searchParams.get('resumable')).toBe('true');
  });

  // ISS-066 (casavoga #887) — liveness is bytes. The host's 15 s heartbeat is an SSE
  // comment the reader never yields, so a quiet but healthy stream (Google took ~54 s
  // to answer 503) used to hit the idle timer and end silently. Red without
  // withByteLiveness: onTimeout('idle') fires after 120 ms and the terminal is lost.
  it('heartbeat comments keep a quiet stream alive past its idle timeout', async () => {
    const enc = new TextEncoder();
    stub(() => new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(FRAME));
        let beats = 0;
        const t = setInterval(() => {
          beats += 1;
          if (beats < 10) { c.enqueue(enc.encode(': heartbeat\n\n')); return; }
          clearInterval(t);
          c.enqueue(enc.encode(TERMINAL));
          c.close();
        }, 40);
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const { subscribeToRun } = await import('../streamsClient.js');
    const seqs: number[] = [];
    let timedOut: string | null = null;
    let closed = false;
    const sub = subscribeToRun(BARE, {
      onEvent: (ev) => { seqs.push(ev.sequence); },
      onTimeout: (kind) => { timedOut = kind; },
      onClose: () => { closed = true; },
      idleTimeoutMs: 120, absoluteTimeoutMs: 60_000,
    });
    await waitFor(() => closed || timedOut !== null);
    sub.close();
    expect(timedOut, 'a stream that only heartbeats for ~360 ms must not idle out at 120 ms').toBeNull();
    expect(closed).toBe(true);
    expect(seqs).toEqual([1, 9]);
  });

  it('withByteLiveness passes the body through unchanged and reports every chunk', async () => {
    const { withByteLiveness } = await import('../streamsClient.js');
    const enc = new TextEncoder();
    const chunks = [': heartbeat\n\n', FRAME, ': heartbeat\n\n'];
    const res = new Response(new ReadableStream<Uint8Array>({ start(c) { for (const k of chunks) c.enqueue(enc.encode(k)); c.close(); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    let n = 0;
    const out = withByteLiveness(res, () => { n += 1; });
    expect(out.status).toBe(200);
    expect(out.headers.get('content-type')).toBe('text/event-stream');
    expect(await out.text()).toBe(chunks.join(''));
    expect(n).toBe(chunks.length);
  });

  it('an endpoint that keeps closing at once with nothing gives up via onError instead of looping', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      stub(() => sse(''));
      const { subscribeToRun } = await import('../streamsClient.js');
      let errored = false;
      let closed = false;
      const sub = subscribeToRun(BARE, { onEvent: () => {}, onError: () => { errored = true; }, onClose: () => { closed = true; }, idleTimeoutMs: 600_000, absoluteTimeoutMs: 600_000 });
      for (let i = 0; i < 60 && !errored; i++) await vi.advanceTimersByTimeAsync(1_000);
      expect(errored).toBe(true);
      expect(closed).toBe(false);
      sub.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('org chart — the RFC 0087 normative read at major 2, not the host alias', () => {
  it('getOrgChart reads /agents/org-chart at major 2 and maps owner.tenantId', async () => {
    stub(() => json({ owner: { tenantId: 't1' }, departments: [{ departmentId: 'd', name: 'D', parentDepartmentId: null, roles: [] }], members: [] }));
    const { getOrgChart } = await import('../../agents/rosterClient.js');
    const chart = await getOrgChart();
    expect(new URL(last().url).pathname).toBe('/agents/org-chart');
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
    expect(chart.tenantId).toBe('t1');
    expect(chart.departments.map((d) => d.departmentId)).toEqual(['d']);
  });

  it('getDepartmentRollup reads /agents/org-chart/{id} at major 2, and a 404 still throws', async () => {
    stub(() => json({ department: { departmentId: 'd a' }, members: [], responsibilities: ['x'] }));
    const { getDepartmentRollup } = await import('../../agents/rosterClient.js');
    const view = await getDepartmentRollup('d a');
    expect(new URL(last().url).pathname).toBe('/agents/org-chart/d%20a');
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
    expect(view.responsibilities).toEqual(['x']);
    stub(() => json({ error: 'not_found' }, 404));
    await expect(getDepartmentRollup('nope')).rejects.toThrow(/404/);
  });
});

describe('run list — RFC 0182 GET /runs at major 2, walking the cursor', () => {
  it('reads /runs at major 2, unbinds ids, and walks nextCursor until the limit is met', async () => {
    let page = 0;
    stub((url) => {
      page += 1;
      const u = new URL(url);
      expect(u.pathname).toBe('/runs');
      if (page === 1) {
        expect(u.searchParams.get('limit')).toBe('100');
        expect(u.searchParams.get('cursor')).toBeNull();
        return json({ runs: Array.from({ length: 100 }, (_, i) => ({ runId: i === 0 ? BOUND : `r${i}`, workflowId: 'w', status: 'completed' })), nextCursor: 'c1' });
      }
      expect(u.searchParams.get('cursor')).toBe('c1');
      expect(u.searchParams.get('limit')).toBe('20');
      return json({ runs: Array.from({ length: 20 }, (_, i) => ({ runId: `s${i}`, workflowId: 'w', status: 'completed' })), nextCursor: 'c2' });
    });
    const { listMyRuns } = await import('../runsClient.js');
    const runs = await listMyRuns({ limit: 120, workflowId: 'w' });
    expect(page, 'stops once the limit is met, even with a cursor left').toBe(2);
    expect(runs).toHaveLength(120);
    expect(headerOf(last().init, 'OpenWOP-Version')).toBe('2.0');
    expect(new URL(last().url).searchParams.get('workflowId')).toBe('w');
    expect(runs[0]!.runId, 'bound ids come back bare, like every other major-2 result').toBe(BARE);
  });

  it('threads the AbortSignal (GAP-ANALYSIS E15) — the reason this is not the SDK call', async () => {
    stub(() => json({ runs: [] }));
    const { listMyRuns } = await import('../runsClient.js');
    const ctl = new AbortController();
    await listMyRuns({ limit: 5, signal: ctl.signal });
    expect(last().init?.signal).toBe(ctl.signal);
  });

  it('listWorkflowRunCosts stays on the host route — costByNode is not a v2 snapshot field', async () => {
    stub(() => json({ runs: [{ runId: 'r', workflowId: 'w', status: 'completed', costByNode: { a: 1 } }] }));
    const { listWorkflowRunCosts } = await import('../runsClient.js');
    const runs = await listWorkflowRunCosts('w');
    expect(new URL(last().url).pathname).toBe('/host/openwop-app/runs');
    expect(runs[0]!.costByNode).toEqual({ a: 1 });
  });
});
