/**
 * Issue #4543 (DSHCD-9) — the run list and the run snapshot withhold a run's
 * payload (inputs, variables, channels, configurable) from a workspace member
 * who neither started the run nor administers the workspace. A Viewer holds
 * `runs:read`, so before this a fired scheduled chat's prompt reached every
 * member of the workspace.
 *
 * Driven over HTTP in a shared workspace, both contracts (headerless v1 and
 * `OpenWOP-Version: 2`): the owner stamp the real run-create path writes is
 * what ownership is decided against.
 *
 * Breaks it (round-1 probes, witnessed): the list / snapshot projection
 * (8fw2g2-rpv-list, rpv-snap), the admin grant (rpv-admin), the poll
 * redaction (rpv-poll), the SSE redaction (rpv-sse), the token grant
 * (rpv-token), the debug-bundle and pin-prefill refusals (rpv-bundle,
 * rpv-prefill — each now asserted by its exact 403 message).
 *
 * The personal-workspace leg is a STACK of grants in `runPayloadReader`
 * (`host/runPayloadAccess.ts`): own personal workspace, then "membership does
 * not define presence", then the tenant-admin grant, then run ownership. Round
 * 1 read the caller's OWN run, which ownership alone satisfies, so removing the
 * personal check was VACUOUS (8fw2g2-rpv-personal). The case now also reads a
 * HOST-FIRED run (owner stamp removed) in that workspace — ownership cannot
 * grant it — and the probe removes the three tenant-level grants together
 * (8fw2g2-rpv-personal-stack-r2). Each of the three alone is still masked by
 * the other two (the personal workspace's owner is its admin): a recorded
 * double guard, not a gap.
 *
 * The diff and `openwop:runs.diagnose` are held to the same rule in the last block.
 * That block also holds the diagnose tool and the builder pairing to the client rule (ADR 1121).
 *
 * `settle` is a 50 ms run-status poll: an honest ceiling (no settle hook).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import { VENDOR_ROOT } from '../src/middleware/protocolVersion.js';
import { runOwner } from '../src/host/runOwner.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';

let server: http.Server;
let BASE = '';
let n = 0;
let storage: Storage;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'builder-pair']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T = unknown> { status: number; body: T; headers: Headers }
/** Narrow views of the response bodies this file reads. */
interface RunRow { runId: string; status?: string; inputs?: unknown; [k: string]: unknown }
interface RunList { runs: RunRow[] }
interface RunEvent { type: string; payload: Record<string, unknown> }
interface EventList { events: RunEvent[] }
interface ErrorBody { error: string; message: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...headers, ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const text = res.status === 204 ? '' : await res.text();
    let out: unknown;
    try { out = text ? JSON.parse(text) : undefined; } catch { out = text; }
    // The ONE place a body is given its expected type; every call site names it.
    return { status: res.status, body: out as T, headers: res.headers };
  };
  return {
    get: <T = unknown>(p: string, h?: Record<string, string>) => call<T>('GET', p, undefined, h),
    post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b),
    put: <T = unknown>(p: string, b?: unknown) => call<T>('PUT', p, b),
  };
}
type Client = ReturnType<typeof client>;
/** The user id each signed-up client acts as: what a chat turn stamps as its acting user. */
const userIds = new WeakMap<Client, string>();
async function signup(c: Client): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `payload-${Date.now()}-${n++}@acme.test` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  userIds.set(c, r.body.user.userId);
  return r.body.user;
}
async function startRun(c: Client, marker: string): Promise<string> {
  const r = await c.post<{ runId: string }>('/runs', { workflowId: 'conformance-noop', inputs: { marker } });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body.runId;
}
const raw = (id: string): string => id.slice(id.lastIndexOf('/') + 1);
const V2 = { 'OpenWOP-Version': '2' };
const PAYLOAD = ['inputs', 'variables', 'channels', 'configurable'];

async function sharedWorkspace(): Promise<{ owner: Client; join: (role: string) => Promise<Client>; ws: string }> {
  const owner = client();
  await signup(owner);
  const ws = (await owner.post<{ workspaceId: string }>('/host/openwop-app/workspaces', { name: `PayloadWS-${n++}` })).body.workspaceId;
  expect((await owner.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
  const join = async (role: string): Promise<Client> => {
    const c = client();
    const u = await signup(c);
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(ws)}/members`, { displayName: role, subject: u.userId, roles: [role] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect((await c.post(`/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
    return c;
  };
  return { owner, join, ws };
}

function rowFor(body: RunList, runId: string): RunRow {
  const row = body.runs.find((r) => raw(r.runId) === raw(runId));
  expect(row, `run ${runId} missing from the list`).toBeDefined();
  return row!;
}

describe('#4543 — run payload is the run owner\'s and the admins\'', () => {
  it('a Viewer lists and opens another member\'s run without its payload, on both contracts', async () => {
    const { owner, join } = await sharedWorkspace();
    const viewer = await join('viewer');
    const runId = await startRun(owner, 'owner-secret-prompt');

    for (const h of [undefined, V2]) {
      const list = await viewer.get<RunList>('/runs?limit=100', h);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      const row = rowFor(list.body, runId);
      expect(row.status).toBeDefined();
      for (const k of PAYLOAD) expect(row, `list leaks ${k}`).not.toHaveProperty(k);
      expect(JSON.stringify(list.body)).not.toContain('owner-secret-prompt');

      const snap = await viewer.get<RunRow>(`/runs/${encodeURIComponent(runId)}`, h);
      expect(snap.status, JSON.stringify(snap.body)).toBe(200);
      expect(snap.body.status).toBeDefined();
      for (const k of PAYLOAD) expect(snap.body, `snapshot leaks ${k}`).not.toHaveProperty(k);
      expect(JSON.stringify(snap.body)).not.toContain('owner-secret-prompt');
    }
  });

  it('the run owner and an Admin read the payload; an Editor reads only their own', async () => {
    const { owner, join } = await sharedWorkspace();
    const admin = await join('admin');
    const editor = await join('editor');
    const ownerRun = await startRun(owner, 'owner-input');
    const editorRun = await startRun(editor, 'editor-input');

    for (const h of [undefined, V2]) {
      const ownerSnap = await owner.get<RunRow>(`/runs/${encodeURIComponent(ownerRun)}`, h);
      expect(ownerSnap.body.inputs, JSON.stringify(ownerSnap.body)).toEqual({ marker: 'owner-input' });

      const adminList = await admin.get<RunList>('/runs?limit=100', h);
      expect(rowFor(adminList.body, ownerRun).inputs).toEqual({ marker: 'owner-input' });
      expect(rowFor(adminList.body, editorRun).inputs).toEqual({ marker: 'editor-input' });

      const editorList = await editor.get<RunList>('/runs?limit=100', h);
      expect(rowFor(editorList.body, editorRun).inputs).toEqual({ marker: 'editor-input' });
      expect(rowFor(editorList.body, ownerRun)).not.toHaveProperty('inputs');
      const editorOnOwner = await editor.get<RunRow>(`/runs/${encodeURIComponent(ownerRun)}`, h);
      expect(editorOnOwner.status).toBe(200);
      expect(editorOnOwner.body).not.toHaveProperty('inputs');
    }
  });

  it('in the caller\'s own personal workspace every payload is theirs', async () => {
    const c = client();
    await signup(c);
    const runId = await startRun(c, 'mine');
    const snap = await c.get<RunRow>(`/runs/${encodeURIComponent(runId)}`, V2);
    expect(snap.body.inputs).toEqual({ marker: 'mine' });
    const list = await c.get<RunList>('/runs?limit=100', V2);
    expect(rowFor(list.body, runId).inputs).toEqual({ marker: 'mine' });

    // EVERY payload, not only the caller's own: a HOST-FIRED run (no owner stamp)
    // in the same personal workspace. Run ownership cannot grant this one, so the
    // read below is decided by the workspace-level grants (header).
    const hostFired = await startRun(c, 'host-fired');
    const row = await storage.getRun(raw(hostFired));
    expect(row?.metadata.owner, 'precondition: the real create path stamps an owner').toBeDefined();
    // `runOwner` also falls back to `actingUserId` (and an anonymous principal),
    // so every ownership source goes, and the precondition reads it through
    // the same function the payload rule uses (round 2 left `actingUserId` and
    // the probe passed on ownership: 8fw2g2-rpv-personal-stack-r2).
    const { owner: _o, actingUserId: _a, anonPrincipal: _p, principalKind: _k, ...unowned } = row!.metadata;
    await storage.updateRun(raw(hostFired), { metadata: unowned });
    const after = await storage.getRun(raw(hostFired));
    expect(runOwner({ tenantId: after!.tenantId, metadata: after!.metadata }), 'no ownership source is left').toBeUndefined();
    const unownedSnap = await c.get<RunRow>(`/runs/${encodeURIComponent(hostFired)}`, V2);
    expect(unownedSnap.status).toBe(200);
    expect(unownedSnap.body.inputs).toEqual({ marker: 'host-fired' });
  });
});

/** Wait for `runId` to reach a terminal status, read as `c`. */
async function settle(c: Client, runId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = await c.get<RunRow | undefined>(`/runs/${encodeURIComponent(runId)}`);
    if (['completed', 'failed', 'cancelled'].includes(r.body?.status ?? '')) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`run ${runId} did not settle`);
}
const SSE = { accept: 'text/event-stream' };
const JSON_EVENTS = { accept: 'application/json' };
const KEPT = new Set(['workflowId', 'nodeId', 'nodeType', 'status', 'attempt', 'durationMs', 'error']);
const poll = (runId: string): string => `/runs/${encodeURIComponent(runId)}/events/poll?limit=1000`;
const events = (runId: string, q = ''): string => `/runs/${encodeURIComponent(runId)}/events${q}`;
const bundle = (runId: string): string => `/runs/${encodeURIComponent(runId)}/debug-bundle`;
const mint = (runId: string): string => `${VENDOR_ROOT}/runs/${encodeURIComponent(raw(runId))}/events/token`;
/** The cookie-less cross-origin SSE the SPA opens with a stream token. */
async function crossOriginStream(ws: string, runId: string, token: string): Promise<{ status: number; text: string }> {
  const r = await fetch(`${BASE}/runs/${encodeURIComponent(toWireRunId(raw(runId), ws))}/events?streamToken=${encodeURIComponent(token)}`, { headers: { ...SSE, ...V2 } });
  return { status: r.status, text: await r.text() };
}

describe('#4543 — the run event log is the run owner\'s and the admins\'', () => {
  it('a Viewer watches another member\'s run without its payload: poll, the JSON events, and every stream mode', async () => {
    const { owner, join } = await sharedWorkspace();
    const viewer = await join('viewer');
    const runId = await startRun(owner, 'owner-secret-prompt');
    await settle(owner, runId);

    // Positive control: the log DOES carry the marker, so its absence below is
    // the redaction and not an empty log.
    const own = await owner.get<EventList>(poll(runId));
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(JSON.stringify(own.body)).toContain('owner-secret-prompt');

    const seen = await viewer.get<EventList>(poll(runId));
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    expect(seen.body.events.length).toBe(own.body.events.length);
    expect(seen.body.events.map((e) => e.type)).toEqual(own.body.events.map((e) => e.type));
    for (const e of seen.body.events) for (const k of Object.keys(e.payload)) expect(KEPT, `poll keeps payload.${k} on ${e.type}`).toContain(k);
    expect(JSON.stringify(seen.body)).not.toContain('owner-secret-prompt');

    const asJson = await viewer.get<EventList>(events(runId), JSON_EVENTS);
    expect(asJson.status).toBe(200);
    expect(asJson.body.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(asJson.body)).not.toContain('owner-secret-prompt');

    for (const q of ['', '?streamMode=debug', '?streamMode=values', '?streamMode=messages']) {
      const sse = await viewer.get<string>(events(runId, q), SSE);
      expect(sse.status, q).toBe(200);
      expect(String(sse.body), `stream ${q}`).not.toContain('owner-secret-prompt');
    }
    const ownSse = await owner.get<string>(events(runId, '?streamMode=debug'), SSE);
    expect(String(ownSse.body)).toContain('owner-secret-prompt');
  });

  it('the stream token carries the minting caller\'s grant across origins, and a redacted grant cannot be upgraded', async () => {
    const { owner, join, ws } = await sharedWorkspace();
    const viewer = await join('viewer');
    const runId = await startRun(owner, 'owner-secret-prompt');
    await settle(owner, runId);

    const viewerTok = (await viewer.get<{ streamToken: string }>(mint(runId))).body.streamToken;
    const ownerTok = (await owner.get<{ streamToken: string }>(mint(runId))).body.streamToken;
    expect(viewerTok.startsWith('v1r.')).toBe(true);
    expect(ownerTok.startsWith('v1.')).toBe(true);

    const redacted = await crossOriginStream(ws, runId, viewerTok);
    expect(redacted.status).toBe(200);
    expect(redacted.text).toContain('event:');
    expect(redacted.text).not.toContain('owner-secret-prompt');

    const full = await crossOriginStream(ws, runId, ownerTok);
    expect(full.status).toBe(200);
    expect(full.text).toContain('owner-secret-prompt');

    // Relabelling a redacted token as a full one breaks its signature.
    expect((await crossOriginStream(ws, runId, viewerTok.replace(/^v1r\./, 'v1.'))).status).toBe(401);
  });

  it('the debug bundle is refused to a member who may not read the payload', async () => {
    const { owner, join } = await sharedWorkspace();
    const viewer = await join('viewer');
    const admin = await join('admin');
    const editor = await join('editor');
    const ownerRun = await startRun(owner, 'owner-bundle');
    const editorRun = await startRun(editor, 'editor-bundle');
    await settle(owner, ownerRun);
    await settle(owner, editorRun);

    const BUNDLE_403 = 'Only the run owner or a workspace admin can export its debug bundle.';
    for (const refusedBy of [viewer, editor]) {
      const r = await refusedBy.get<ErrorBody>(bundle(ownerRun));
      expect(r.status).toBe(403);
      expect(r.body.message).toBe(BUNDLE_403);
      expect(JSON.stringify(r.body)).not.toContain('owner-bundle');
    }
    const byOwner = await owner.get(bundle(ownerRun));
    expect(byOwner.status).toBe(200);
    expect(JSON.stringify(byOwner.body)).toContain('owner-bundle');
    expect(JSON.stringify((await admin.get(bundle(ownerRun))).body)).toContain('owner-bundle');
    expect(JSON.stringify((await editor.get(bundle(editorRun))).body)).toContain('editor-bundle');

    // An Editor polls their own run in full and another member's without payload.
    expect(JSON.stringify((await editor.get(poll(editorRun))).body)).toContain('editor-bundle');
    expect(JSON.stringify((await editor.get(poll(ownerRun))).body)).not.toContain('owner-bundle');
  });

  it('the pin prefill copies node outputs only from a run the caller may read the payload of', async () => {
    const { owner, join } = await sharedWorkspace();
    const editor = await join('editor');
    const wf = `payload-prefill-${n++}`;
    const made = await owner.post('/host/openwop-app/workflows', {
      workflowId: wf,
      nodes: [{ nodeId: 'a', typeId: 'core.noop' }],
      edges: [],
      metadata: { name: wf, lifecycle: { transient: true, generatedBy: 'test' } },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const run = await owner.post<{ runId: string }>('/runs', { workflowId: wf, inputs: { marker: 'owner-prefill' } });
    expect(run.status, JSON.stringify(run.body)).toBeLessThan(300);
    await settle(owner, run.body.runId);

    const prefill = <T>(c: Client) => c.post<T>(`/host/openwop-app/workflows/${wf}/pins/from-run`, { runId: raw(run.body.runId) });
    const refused = await prefill<ErrorBody>(editor);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.message).toBe('Only the run owner or a workspace admin can prefill pins from this run.');
    expect(JSON.stringify(refused.body)).not.toContain('owner-prefill');
    const allowed = await prefill<{ pinned: string[] }>(owner);
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body.pinned).toEqual(['a']);
  });
});

interface DiffSide { type: string; payload: Record<string, unknown> }
interface RunDiff { divergedAtSeq: number | null; eventDiffs: Array<{ seq: number; op: string; aEvent?: DiffSide; bEvent?: DiffSide }>; stateDiff: Record<string, unknown> }

describe('#4543 — the run diff and the diagnose tool follow the same rule', () => {
  it('the diff shows event payloads only to a caller who may read both runs', async () => {
    const { owner, join } = await sharedWorkspace();
    const viewer = await join('viewer');
    const admin = await join('admin');
    const editor = await join('editor');
    const first = await startRun(owner, 'owner-diff-one');
    const second = await startRun(owner, 'owner-diff-two');
    const editorRun = await startRun(editor, 'editor-diff');
    for (const r of [first, second, editorRun]) await settle(owner, r);
    const diff = async (c: Client, a: string, b: string): Promise<RunDiff & { withheld: string | null }> => {
      const r = await c.get<RunDiff>(`/runs/${encodeURIComponent(a)}:diff?against=${encodeURIComponent(raw(b))}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return { ...r.body, withheld: r.headers.get('x-run-results-withheld') };
    };

    // Positive control: the inputs differ, and both the owner and an admin see how.
    for (const c of [owner, admin]) {
      const seenInFull = await diff(c, first, second);
      expect(seenInFull.withheld).toBeNull();
      const full = JSON.stringify(seenInFull);
      expect(full).toContain('owner-diff-one');
      expect(full).toContain('owner-diff-two');
    }

    const seen = await diff(viewer, first, second);
    expect(JSON.stringify(seen)).not.toContain('owner-diff');
    // Nor does it report that the withheld inputs differ.
    expect(seen.eventDiffs.map((d) => (d.aEvent ?? d.bEvent)?.type)).not.toContain('run.started');
    // But it says the results were left out, whether or not they differ.
    expect(seen.withheld).toBe('true');
    expect((await diff(viewer, first, first)).withheld).toBe('true');

    // One readable run and one that is not, in both positions: neither side's payload.
    for (const [a, b] of [[editorRun, first], [first, editorRun]] as const) {
      const mixed = await diff(editor, a, b);
      expect(JSON.stringify(mixed)).not.toContain('owner-diff');
      expect(mixed.withheld).toBe('true');
      // One side's variables against nothing would read as a difference.
      expect(mixed.stateDiff).toEqual({});
      expect(mixed.eventDiffs.map((d) => (d.aEvent ?? d.bEvent)?.type)).not.toContain('run.started');
      for (const d of mixed.eventDiffs) for (const e of [d.aEvent, d.bEvent]) for (const k of Object.keys(e?.payload ?? {})) expect(KEPT, `diff keeps payload.${k}`).toContain(k);
    }
  });

  it('runs.diagnose gives a member who may not read the payload the failing step and error, without the excerpts', async () => {
    const { owner, join, ws } = await sharedWorkspace();
    const viewer = await join('viewer');
    const admin = await join('admin');
    const wf = `payload-diagnose-${n++}`;
    const made = await owner.post('/host/openwop-app/workflows', {
      workflowId: wf,
      nodes: [
        { nodeId: 'before', typeId: 'core.noop', inputs: { found: 'owner-step-output' } },
        { nodeId: 'boom', typeId: 'core.fail', config: { code: 'quota_used_up', message: 'The daily quota is used up.' } },
      ],
      edges: [{ edgeId: 'e1', sourceNodeId: 'before', targetNodeId: 'boom' }],
      metadata: { name: wf, lifecycle: { transient: true, generatedBy: 'test' } },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const run = await owner.post<{ runId: string }>('/runs', { workflowId: wf, inputs: {} });
    expect(run.status, JSON.stringify(run.body)).toBeLessThan(300);
    await settle(owner, run.body.runId);
    const runId = raw(run.body.runId);

    interface Diagnosis { failedNodeId?: string; failedNode?: { typeId: string }; error?: { code: string; message: string }; failedEvent?: Record<string, unknown>; predecessorOutputs?: unknown[]; payloadWithheld?: boolean; links?: { runDetail?: string; debugInBuilder?: string } }
    const diagnose = async (c: Client): Promise<{ text: string; body: Diagnosis }> => {
      const text = (await createAgentToolProvider({ tenantId: ws, actingUserId: userIds.get(c)! }).executeTool({ name: 'openwop:runs.diagnose', input: { runId } })).content;
      return { text, body: JSON.parse(text) as Diagnosis };
    };
    const expectFull = async (c: Client): Promise<void> => {
      const full = await diagnose(c);
      expect(full.text).toContain('owner-step-output');
      expect(full.body.payloadWithheld).toBeUndefined();
      expect(full.body.links?.debugInBuilder).toBeDefined();
    };
    const expectWithheld = async (c: Client): Promise<void> => {
      const seen = await diagnose(c);
      expect(seen.text).not.toContain('owner-step-output');
      expect(seen.body.predecessorOutputs).toEqual([]);
      expect(seen.body.payloadWithheld).toBe(true);
      for (const k of Object.keys(seen.body.failedEvent ?? {})) expect(KEPT, `diagnose keeps payload.${k}`).toContain(k);
      // Still enough to explain the failure.
      expect(seen.body.failedNodeId).toBe('boom');
      expect(seen.body.failedNode?.typeId).toBe('core.fail');
      expect(seen.body.error).toMatchObject({ code: 'quota_used_up', message: 'The daily quota is used up.' });
      expect(seen.body.links?.runDetail).toBe(`/runs/${runId}`);
      expect(seen.body.links?.debugInBuilder).toBeUndefined();
    };
    await expectFull(owner);
    await expectFull(admin);
    await expectWithheld(viewer);

    // A run with no recorded owner: the admins', as on the run page.
    const { owner: _o, actingUserId: _a, anonPrincipal: _p, principalKind: _k, ...unowned } = (await storage.getRun(runId))!.metadata;
    await storage.updateRun(runId, { metadata: unowned });
    await expectFull(admin);
    await expectWithheld(viewer);
  });

  it('a run for a client the member is not in is no run at all to the diagnose tool or the builder pairing', async () => {
    const { owner, join, ws } = await sharedWorkspace();
    const org = async (name: string): Promise<string> => {
      const r = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.orgId;
    };
    const [orgA, orgB] = [await org('Client A'), await org('Client B')];
    const memberA = await join('viewer');
    const admin = await join('admin');
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgA)}/members`, { displayName: 'A', subject: userIds.get(memberA), roles: ['viewer'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);

    const workflowId = `payload-client-${n++}`;
    const failedRun = async (orgId: string): Promise<string> => {
      const now = new Date().toISOString();
      const runId = `payload-client-run-${n++}`;
      await storage.insertRun({ runId, tenantId: ws, workflowId, status: 'failed', inputs: {}, configurable: {}, metadata: { 'openwop-app.campaignOps': { orgId } }, error: { code: 'provider_error', message: 'client-only words' }, createdAt: now, updatedAt: now });
      return runId;
    };
    const [runA, runB] = [await failedRun(orgA), await failedRun(orgB)];

    const diagnose = async (c: Client, runId: string): Promise<string> =>
      (await createAgentToolProvider({ tenantId: ws, actingUserId: userIds.get(c)! }).executeTool({ name: 'openwop:runs.diagnose', input: { runId } })).content;
    expect(await diagnose(memberA, runA)).toContain('client-only words');
    expect(await diagnose(admin, runB)).toContain('client-only words');
    const refused = await diagnose(memberA, runB);
    expect(refused).toContain('No such run');
    expect(refused, 'the same answer as a run that does not exist').toBe(await diagnose(memberA, 'no-such-run'));

    // The pairing keeps a last run for `read-canvas` to describe: only one the person may open.
    const paired = async (c: Client, lastRunId: string): Promise<string | null> => {
      const r = await c.put<{ lastRunId: string | null }>('/host/openwop-app/builder-pair/context', { conversationId: `pair-${n++}`, workflowId, lastRunId });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.lastRunId;
    };
    expect(await paired(memberA, runA)).toBe(runA);
    expect(await paired(admin, runB)).toBe(runB);
    expect(await paired(memberA, runB)).toBeNull();
  });
});
