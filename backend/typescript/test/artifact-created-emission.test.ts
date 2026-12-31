/**
 * G8 discriminator — does a REAL run emit `artifact.created`?
 *
 * The claim history matters here. A grep over the backend src .ts population
 * found ZERO emit sites and I reported "advertised but emitted nowhere" at ~85%.
 * That was a POPULATION error: node behaviour ships in PACKS, and
 * `packs/feature.documents.nodes/index.mjs:125` emits
 * `ctx.emit('artifact.created', artifact)` when the assembled template binds an
 * `artifactTypeId`. The executor's `ctx.emit` (executor.ts:481) appends verbatim
 * to the run-event log. openwop-1 refused to record the negative from a grep and
 * asked for a run — this is that run, and it discriminates BOTH directions:
 *
 *  - bound template   → the event MUST appear, typed and marked registered
 *  - unbound template → the event MUST NOT appear (emission is conditional,
 *    so its absence on the unbound path proves the bound path's presence is
 *    caused by the binding, not ambient)
 *
 * No prior test anywhere asserts this event from a live run — the docblocks in
 * cad/campaign-studio/drawings tests mention it in prose only.
 *
 * TST-BZD-16 (grade-tests w66). Red when the documents pack stops emitting, stops marking
 * a registered type `registered`, or emits for an UNBOUND template. Honest ceiling: run
 * settle is a bounded status poll (no hook exists to await a background run).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { render as renderTwin3d } from '../../../packs/feature.twin3d.nodes/index.mjs';
import { ARTIFACT_TYPES, NODE_KINDS, VIEW_KEYS, OPENFLOW3D } from '../../../packs/feature.twin3d.nodes/twinSchemaFacts.mjs';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { getEventLog } from '../src/executor/eventLog.js';
import { bareRunId } from './support/bareRunId.js';
import { envKeyPrincipalId } from '../src/middleware/envKeyPrincipal.js';

// Static imports hoist above beforeAll, and the provider registry reads
// OPENWOP_COMPAT_PROVIDER_ENABLED at module load — so src modules are imported
// DYNAMICALLY after the env is set, or 'compat' is never in aiProviders.supported.
let registerWorkflow: (def: WorkflowDefinition) => void;

const TOKEN = 'dev-token';
const TENANT = 'tenant-dev';
const ORG = 'org-g8';

let BASE = '';
let server: http.Server;
let templateBoundId = '';
let templateUnboundId = '';

// Load headroom: this boot took ~30s and hit the 30s hookTimeout in two merge trains
// on 2026-10-15 at load1 13-17 (slot 95r/95r'); it passes quiet. A timeout here is
// CPU contention, not a regression, so the budget sits well above the measured worst.
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  // ADR 0561 — scope the key to the tenant this suite actually operates under.
  process.env.OPENWOP_API_KEY = `${TOKEN}:${TENANT}`;

  // The generate node drafts via the run-scoped provider. `mock` is the
  // deterministic conformance provider (SUPPORTED_PROVIDERS includes it), chat
  // path gated on OPENWOP_TEST_SEAM_ENABLED — no network, no key.
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';

  const { createApp } = await import('../src/index.js');
  const { createTemplate } = await import('../src/features/documents/documentsService.js');
  ({ registerWorkflow } = await import('../src/host/workflowsRegistry.js'));
  // The mock provider returns '' unless PROGRAMMED per nodeId — an unprogrammed
  // run fails `generation_empty`, which is how the first attempt died.
  const { programMock } = await import('../src/providers/dispatchMock.js');
  programMock('gen', [{ content: 'Generated one-pager body.' }, { content: 'Generated one-pager body.' }]);
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 't', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });

  // Templates created in-process: template CRUD is not what this probe tests,
  // and `doc.one-pager` is a host-native registered artifact type.
  // ADR 0832 — the seam's org floor checks the run's person against the org the
  // node names, as the HTTP doors do. So the templates' org is a real org of this
  // tenant, and the run's actor — the operator env key, `bearer:<first 8>` (the
  // principal `POST /v1/runs` stamps) — is its owner. It used to be a bare id.
  const { createOrg } = await import('../src/host/accessControlService.js');
  await createOrg({ tenantId: TENANT, createdBy: 'g8-probe', name: 'G8', orgId: ORG, ownerSubject: envKeyPrincipalId(TOKEN) });
  const bound = await createTemplate({
    tenantId: TENANT, orgId: ORG, name: 'G8 bound', kind: 'doc', outputFormat: 'markdown',
    promptBody: 'Write a one-pager about {{topic}}.', artifactTypeId: 'doc.one-pager', createdBy: 'g8-probe',
  });
  templateBoundId = bound.templateId;
  const unbound = await createTemplate({
    tenantId: TENANT, orgId: ORG, name: 'G8 unbound', kind: 'doc', outputFormat: 'markdown',
    promptBody: 'Write a one-pager about {{topic}}.', createdBy: 'g8-probe',
  });
  templateUnboundId = unbound.templateId;
}, 120_000);

afterAll(async () => {
  // A failed boot leaves `server` unset; do not add a second, misleading error.
  if (server) await new Promise<void>((r) => server.close(() => r()));
});

async function jsonFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: (await res.json()) as T };
}

function defFor(workflowId: string, templateId: string): WorkflowDefinition {
  return {
    workflowId,
    nodes: [{
      nodeId: 'gen',
      typeId: 'feature.documents.nodes.generate-from-template',
      config: {},
      // Executor input entries are LITERALS passed through unchanged
      // (types.ts §inputs) — a {literal: x} wrapper arrives as an object and
      // stringifies to '', which presented as "Template not found."
      inputs: {
        templateId,
        orgId: ORG,
        provider: 'mock',
        parameters: { topic: 'conformance' },
      },
    }],
    edges: [],
  };
}

async function runToCompletion(workflowId: string): Promise<{ runId: string; status: string; events: Array<{ type: string; payload?: Record<string, unknown> }> }> {
  const create = await jsonFetch<{ runId: string }>('/runs', {
    method: 'POST', body: JSON.stringify({ workflowId, tenantId: TENANT, inputs: {} }),
  });
  expect(create.status, `run create failed: ${JSON.stringify(create.body)}`).toBe(201);
  const { runId } = create.body;
  let status = 'running';
  for (let i = 0; i < 60 && (status === 'running' || status === 'pending'); i++) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await jsonFetch<{ status: string }>(`/runs/${runId}`);
    status = st.body.status;
  }
  const ev = await jsonFetch<{ events: Array<{ type: string; payload?: Record<string, unknown> }> }>(`/runs/${runId}/events/poll?fromSeq=0&limit=200`);
  return { runId, status, events: ev.body.events ?? [] };
}

describe('G8 — artifact.created emission from a real run', () => {
  it('a template BOUND to a registered artifact type emits artifact.created', async () => {
    registerWorkflow(defFor('g8.emission.bound', templateBoundId));
    const { runId, status, events } = await runToCompletion('g8.emission.bound');
    const failedPayload = events.find((e) => e.type === 'node.failed')?.payload;
    expect(status, `run did not complete; node.failed: ${JSON.stringify(failedPayload)}`).toBe('completed');
    const created = events.filter((e) => e.type === 'artifact.created');
    expect(created.length, `no artifact.created among: ${events.map((e) => e.type).join(', ')}`).toBe(1);
    // The payload is the RFC 0071 substance — typed and marked registered.
    const p = created[0]!.payload ?? {};
    // Validate against the CANONICAL payload schema, not against the field names
    // this host happens to emit. The previous assertion read `p.artifactTypeId`
    // and was green for years while the event carried NEITHER required field
    // (`artifactId`, `artifactType`) — the RFC 0142 leg-B witness caught it on its
    // first real run. A test that mirrors the implementation cannot detect the
    // implementation being wrong about the contract.
    const { default: Ajv2020 } = await import('ajv/dist/2020.js');
    const { corpusSchemaId, registerCorpusSchemas } = await import('./support/corpusSchema.js');
    // From the PACKAGE's v2 tree, not the vendored copy (RFC 0145 G2, RFC 0266 §D).
    const ajv = registerCorpusSchemas(new Ajv2020({ strict: false, allErrors: true }));
    const validate = ajv.getSchema(corpusSchemaId('run-event-payloads.schema.json', '/$defs/artifactCreated'))!;
    expect(validate(p), `payload violates §artifactCreated: ${JSON.stringify(validate.errors ?? [])}`).toBe(true);
    expect(p.artifactType, 'the REQUIRED canonical field').toBe('doc.one-pager');
    // ADR 0812 P2b — the major-2 wire RENAMES the alias to `artifactType`
    // (`storage/payloadKeyAliases.json`); the stored event keeps it for internal readers.
    expect(p.artifactTypeId, 'major 2 carries only the seated name').toBeUndefined();
    const stored = (await getEventLog().list(bareRunId(runId), { contract: 1 })).find((e) => e.type === 'artifact.created');
    expect((stored?.payload as { artifactTypeId?: unknown } | undefined)?.artifactTypeId, 'deprecated alias, retained for internal readers').toBe('doc.one-pager');
    expect(p.registered, 'type is host-native and MUST be marked registered').toBe(true);
    // `valid` is a host field outside the closed v2 `artifactCreated`, so it is read from storage too.
    expect((stored?.payload as { valid?: unknown } | undefined)?.valid, 'payload failed schema validation').toBe(true);
  });

  it('an UNBOUND template completes WITHOUT the event — the binding causes the emission', async () => {
    registerWorkflow(defFor('g8.emission.unbound', templateUnboundId));
    const { status, events } = await runToCompletion('g8.emission.unbound');
    expect(status).toBe('completed');
    expect(events.some((e) => e.type === 'artifact.created'), 'unbound template emitted artifact.created').toBe(false);
  });
});

// ADR 1251 — the twin3d render node builds the community.openflow3d.canvas.twin3d
// artifact a run emits. Moved here from packs/feature.twin3d.nodes/test/, which no
// gate ran.
describe('ADR 1251 — feature.twin3d.nodes render', () => {
  const scenario = {
    version: 1,
    name: 'Line',
    nodes: [
      { type: 'sink', id: 'out' },
      { type: 'track', id: 'belt', path: { start: [0, 0.8, 0], segments: [{ straight: 10 }] }, exits: ['out'] },
      { type: 'source', id: 'in', output: 'belt', interval: 4 },
    ],
  };

  it('emits a community.openflow3d.canvas.twin3d artifact, keeping only known view keys', async () => {
    const r = await renderTwin3d({ inputs: { scenario, view: { heat: 'congestion', junk: 1 } } });
    expect(r.status).toBe('success');
    expect(r.outputs.artifact.artifactTypeId).toBe('community.openflow3d.canvas.twin3d');
    expect(r.outputs.artifact.title).toBe('Line');
    expect(r.outputs.artifact.payload.view).toEqual({ heat: 'congestion' });
    expect(r.outputs.artifact.payload.scenario).toBe(scenario);
  });

  it('accepts every node kind the vendored openflow3d schema lists, and refuses any other', async () => {
    for (const kind of NODE_KINDS) {
      const r = await renderTwin3d({ inputs: { scenario: { version: 1, nodes: [{ type: kind, id: 'n1' }] } } }).catch((e: Error) => e);
      expect(r instanceof Error ? r.message : '', kind).not.toMatch(/type must be/);
    }
    await expect(renderTwin3d({ inputs: { scenario: { version: 1, nodes: [{ type: 'robot-cell', id: 'r1' }] } } }))
      .rejects.toThrow(/nodes\[0\]\.type must be an openflow3d node kind/);
  });

  it('accepts the scenario as JSON text', async () => {
    const r = await renderTwin3d({ inputs: { source: JSON.stringify(scenario), title: 'Custom' } });
    expect(r.outputs.artifact.title).toBe('Custom');
  });

  it('fails fast, naming each bad path', async () => {
    await expect(renderTwin3d({ inputs: { scenario: { version: 2, nodes: [] } } })).rejects.toThrow(/version must be 1/);
    const bad = { version: 1, nodes: [{ type: 'track', id: 'a', exits: ['nope'] }, { type: 'sink', id: 'a' }, { type: 'Belt!', id: 'x/y' }] };
    const e = await renderTwin3d({ inputs: { scenario: bad } }).then(() => null, (err: unknown) => err as { code?: string; message: string });
    expect(e?.code).toBe('validation_error');
    expect(e?.message).toMatch(/nodes\[1\]\.id duplicates "a"/);
    expect(e?.message).toMatch(/nodes\[2\]\.type/);
    expect(e?.message).toMatch(/nodes\[0\]\.exits\[0\] names unknown node "nope"/);
  });
});

// ADR 1251 — the canvas type validates against openflow3d's OWN twin schema
// (vendored by scripts/vendor-openflow3d-twin.mjs), and the viewer, the schema and the
// render node are pinned to one openflow3d commit (vendor.openwop.openflow3d-twin3d-viewer/
// openflow3d.json). Red when any of the three is regenerated without the others, when the
// vendored schema is edited by hand, or when the viewer stops reading a kind or type id
// the schema admits.
describe('ADR 1251 — openflow3d twin schema and viewer stay pinned together', () => {
  const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
  const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
  const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
  const pin = JSON.parse(read('packs/vendor.openwop.openflow3d-twin3d-viewer/openflow3d.json')) as {
    version: string; commit: string;
    entry: { file: string; bytes: number; sha256: string };
    twinSchema: { file: string; sha256: string; sources: Record<string, { canonicalSha256: string }> };
    nodeFacts: { file: string; sha256: string };
  };
  const schema = JSON.parse(read(pin.twinSchema.file)) as {
    $ref: string; $defs: Record<string, { $id: string; properties: Record<string, { enum?: string[]; properties?: Record<string, unknown>; items?: { oneOf: Array<{ properties: { type: { const: string } } }> } }> }>;
  };
  const twin = schema.$defs['twin-artifact-v1.json']!;
  const scenario = {
    version: 1,
    name: 'Line',
    nodes: [
      { type: 'sink', id: 'out' },
      { type: 'track', id: 'belt', path: { start: [0, 0.8, 0], segments: [{ straight: 10 }] }, exits: ['out'] },
      { type: 'source', id: 'in', output: 'belt', interval: 4 },
    ],
  };

  it('every pinned file matches the pin, at one openflow3d commit', () => {
    const entry = readFileSync(join(ROOT, pin.entry.file));
    expect(entry.length).toBe(pin.entry.bytes);
    expect(entry.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(sha(entry), 'entry.html changed without re-running the vendor script').toBe(pin.entry.sha256);
    expect(sha(read(pin.twinSchema.file)), 'the vendored schema was edited or regenerated alone').toBe(pin.twinSchema.sha256);
    expect(sha(read(pin.nodeFacts.file))).toBe(pin.nodeFacts.sha256);
    expect(OPENFLOW3D).toEqual({ version: pin.version, commit: pin.commit });
    expect(read('packs/vendor.openwop.openflow3d-twin3d-viewer/README.md')).toContain(pin.commit);
  });

  it('the vendored schema is openflow3d\'s published schemas, verbatim', () => {
    const byFile: Record<string, string> = {
      'schema/twin-artifact-v1.json': 'twin-artifact-v1.json',
      'schema/scenario-v1.json': 'scenario-v1.json',
      'schema/scenario-extra-v1.json': 'scenario-extra-v1.json',
    };
    for (const [source, def] of Object.entries(byFile)) {
      expect(sha(JSON.stringify(schema.$defs[def])), source).toBe(pin.twinSchema.sources[source]!.canonicalSha256);
    }
    expect(schema.$ref).toBe(twin.$id);
    const pack = JSON.parse(read('packs/feature.twin3d.canvas-twin3d/pack.json')) as { artifactTypes: Array<{ artifactTypeId: string; schemaRef: string }> };
    expect(`packs/feature.twin3d.canvas-twin3d/${pack.artifactTypes[0]!.schemaRef}`).toBe(pin.twinSchema.file);
    expect(pack.artifactTypes[0]!.artifactTypeId).toBe(ARTIFACT_TYPES[0]);
  });

  it('the node facts are derived from the schema, and the viewer reads every kind and type id in it', () => {
    const kinds = new Set<string>();
    for (const def of ['scenario-v1.json', 'scenario-extra-v1.json']) {
      for (const alt of schema.$defs[def]!.properties.nodes!.items!.oneOf) kinds.add(alt.properties.type.const);
    }
    expect([...NODE_KINDS]).toEqual([...kinds].sort());
    expect([...VIEW_KEYS]).toEqual(Object.keys(twin.properties.view!.properties!));
    expect([...ARTIFACT_TYPES]).toEqual(twin.properties.type!.enum);
    const entry = read(pin.entry.file);
    for (const kind of NODE_KINDS) expect(entry, `viewer has no "${kind}"`).toMatch(new RegExp(`["'\`]${kind}["'\`]`));
    for (const type of ARTIFACT_TYPES) expect(entry, `viewer does not read ${type}`).toContain(type);
  });

  it('the render node\'s output is a valid artifact of the registered type, and the schema refuses what the node refuses', async () => {
    const { loadArtifactTypePacks } = await import('../src/host/artifactTypePackLoader.js');
    const { validateArtifact } = await import('../src/host/artifactTypes.js');
    const root = mkdtempSync(join(tmpdir(), 'owp-twin3d-'));
    try {
      symlinkSync(join(ROOT, 'packs/feature.twin3d.canvas-twin3d'), join(root, 'feature.twin3d.canvas-twin3d'));
      const out = loadArtifactTypePacks({ roots: [root] });
      expect(out.errors.filter((e) => JSON.stringify(e).includes('twin3d'))).toEqual([]);
      const r = await renderTwin3d({ inputs: { scenario, view: { heat: 'congestion', bottlenecks: true, junk: 1 } } });
      const { artifactTypeId, payload } = r.outputs.artifact;
      expect(validateArtifact(artifactTypeId, payload)).toMatchObject({ valid: true });
      expect(validateArtifact(artifactTypeId, { scenario: { version: 1, nodes: [{ type: 'robot-cell', id: 'r1' }] } }).valid).toBe(false);
      expect(validateArtifact(artifactTypeId, { scenario, view: { junk: 1 } }).valid).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    // The same verdicts straight from the vendored file, without the host's loader.
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    expect(validate({ scenario })).toBe(true);
    expect(validate({ scenario: { version: 2, nodes: [] } })).toBe(false);
  });
});
