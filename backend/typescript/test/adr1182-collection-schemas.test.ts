/**
 * ADR 1182 P5 (Data A+ plan WS11 DOC-7) — a collection declares the JSON Schema
 * of its rows, and the `DurableCollection` write seam checks every value.
 *
 * WARN is the default outside the test runner: an invalid value is STILL
 * WRITTEN, counted, and logged with its path and rule (never the value), so an
 * existing install is never broken by a schema. ENFORCE (the default under the
 * test runner, like the ADR 1180 value cap) refuses the write before anything,
 * the tenant-index marker included, is stored. A read never fails on a schema:
 * a stored row that does not match is counted and returned.
 *
 * Red when: an invalid write in warn mode is refused or not counted (2); a
 * valid write logs or counts as invalid (2); enforce lets an invalid value or
 * its marker through (3); a read drops or throws on a mismatching row (4); a
 * malformed or conflicting schema is accepted (6); a reference consumer's real
 * writer stops matching its declared schema (7), or recordRevision swallows an enforce refusal (8).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  HostExtValueSchemaError,
  __resetHostExtSchemaCounts,
  hostExtSchemaMode,
  hostExtSchemaSnapshot,
} from '../src/host/hostExtSchema.js';
import { declareCollection, collectionDeclaration, type CollectionDeclaration } from '../src/host/dataCatalog.js';
import { collectionSchemaCheck } from '../src/features/data-health/service.js';
import type { Storage } from '../src/storage/storage.js';
import type { WorkflowDefinition } from '../src/executor/types.js';

interface Row { id: string; tenantId: string; count: number; label?: string }
const NS = 'test:schema-warn';
const DECL: CollectionDeclaration = {
  owner: 'test', description: 'a schema test store', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 1 },
  schema: {
    type: 'object', required: ['id', 'tenantId', 'count'], additionalProperties: false,
    properties: { id: { type: 'string' }, tenantId: { type: 'string' }, count: { type: 'integer', minimum: 0 }, label: { type: 'string' } },
  },
};
declareCollection(NS, DECL);

const ENV = ['OPENWOP_HOSTEXT_SCHEMA_MODE', 'NODE_ENV', 'VITEST'] as const;
const SECRET = 'value-that-must-never-reach-a-log';

function captureLogs(): () => Array<Record<string, unknown>> {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { chunks.push(String(chunk)); return true; });
  return () => chunks.flatMap((c) => c.split('\n')).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return null; } })
    .filter((l): l is Record<string, unknown> => l !== null && typeof l.msg === 'string' && l.msg.startsWith('hostext_value_schema_invalid'));
}

let storage: Storage;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  delete process.env.OPENWOP_HOSTEXT_SCHEMA_MODE;
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  __resetHostExtSchemaCounts();
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.restoreAllMocks();
});

const col = () => new DurableCollection<Row>(NS, (r) => r.id, undefined, (r) => r.tenantId);
/** Deliberately wrong at runtime: `count` is a string, plus an undeclared field. */
const invalidRow = (id: string): Row => JSON.parse(JSON.stringify({ id, tenantId: 't1', count: 'many', note: SECRET })) as Row;

describe('ADR 1182 DOC-7 — collection schemas at the write seam', () => {
  it('1. defaults to enforce only under the test runner, warn everywhere else', () => {
    process.env.VITEST = 'true';
    expect(hostExtSchemaMode()).toBe('enforce');
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    expect(hostExtSchemaMode()).toBe('warn');
    process.env.NODE_ENV = 'development';
    expect(hostExtSchemaMode()).toBe('warn');
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'off';
    expect(hostExtSchemaMode()).toBe('off');
  });

  it('2. warn: an invalid write is accepted and counted; a valid write is silent', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'warn';
    const logs = captureLogs();
    const c = col();

    await c.put({ id: 'ok-1', tenantId: 't1', count: 3, label: 'fine' });
    expect(await c.putIfAbsent({ id: 'ok-2', tenantId: 't1', count: 0 })).toBe(true);
    expect(logs()).toEqual([]);
    expect(hostExtSchemaSnapshot()).toMatchObject({ writesChecked: 2, writesInvalid: 0, readsInvalid: 0, namespaces: [] });

    await c.put(invalidRow('bad-1'));
    expect(await c.putIfAbsent(invalidRow('bad-2'))).toBe(true);
    expect(await c.compareAndSwap(null, invalidRow('bad-3'))).toBe(true);
    // All three were stored, marker and row.
    for (const id of ['bad-1', 'bad-2', 'bad-3']) expect(await storage.kvGet(`hostext:${NS}:${id}`)).not.toBeNull();
    expect((await c.listForTenantIndexed('t1')).map((r) => r.id).sort()).toEqual(['bad-1', 'bad-2', 'bad-3', 'ok-1', 'ok-2']);

    const snap = hostExtSchemaSnapshot();
    expect(snap).toMatchObject({ mode: 'warn', writesChecked: 5, writesInvalid: 3 });
    expect(snap.namespaces).toEqual([expect.objectContaining({ namespace: NS, writesInvalid: 3 })]);
    // One line per namespace per window, naming the path and rule, never the value.
    const lines = logs().filter((l) => l.msg === 'hostext_value_schema_invalid');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ namespace: NS, mode: 'warn', suppressed: 0 });
    expect(typeof lines[0]!.keyword).toBe('string');
    expect(JSON.stringify(logs())).not.toContain(SECRET);
    expect(JSON.stringify(logs())).not.toContain('many');

    // Data Health reports it, as info: the writes were stored.
    const check = collectionSchemaCheck(snap);
    expect(check).toMatchObject({ id: 'collection-schemas', status: 'info', code: 'invalid', params: { writesInvalid: 3, mode: 'warn' } });
    // Review LOW 10 — structured, so the page can format each count.
    // The count is writes plus reads (the listing above read the three invalid rows back).
    expect(check.params).toMatchObject({ topCount: 1, ns0: NS, nsInvalid0: snap.writesInvalid + snap.readsInvalid });
    expect(snap.readsInvalid).toBeGreaterThan(0);
    expect(check.action).toContain('not lost data');
    // Review LOW 9 — under enforce the writes were refused, so the action must not say "not lost".
    const enforced = collectionSchemaCheck({ ...snap, mode: 'enforce' });
    expect(enforced.action).toContain('refused');
    expect(enforced.action).not.toContain('not lost data');
    // CS-3 — refused writes are data that was not saved: attention, not info.
    expect(enforced.status).toBe('attention');
    // DATA-SCH-1 — schemas declared, nothing checked: never `ok`/`clean`.
    const unchecked = collectionSchemaCheck({ ...snap, writesChecked: 0, writesInvalid: 0, readsInvalid: 0, namespaces: [] });
    expect(unchecked).toMatchObject({ status: 'info', code: 'unchecked' });
    expect(unchecked.detail).toContain('On this server');
  });

  it('3. enforce: an invalid write throws a typed error and stores nothing, not even the marker', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'enforce';
    const c = col();
    await expect(c.put(invalidRow('x'))).rejects.toBeInstanceOf(HostExtValueSchemaError);
    await expect(c.putIfAbsent(invalidRow('y'))).rejects.toMatchObject({ code: 'hostext_value_schema_invalid', namespace: NS });
    await expect(c.compareAndSwap(null, invalidRow('z'))).rejects.toBeInstanceOf(HostExtValueSchemaError);
    for (const id of ['x', 'y', 'z']) expect(await storage.kvGet(`hostext:${NS}:${id}`)).toBeNull();
    expect(await storage.kvList(`hostextidx:${NS}:`)).toEqual([]);
    await c.put({ id: 'fine', tenantId: 't1', count: 1 }); // a valid one still goes through
    expect(await c.get('fine')).toEqual({ id: 'fine', tenantId: 't1', count: 1 });
  });

  it('3b. ADR 1222 D7: a discriminated, composite reference is shape-checked at write, with no read', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'enforce';
    const ns = 'test:ref-shape';
    declareCollection(ns, {
      owner: 'test', description: 'a reference-shape test store', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 },
      references: [
        { field: 'resourceId', target: 'test:a', onDelete: 'cascade', when: { field: 'resourceType', in: ['a'] }, idBefore: '#' },
        { field: 'resourceId', target: 'test:b', onDelete: 'cascade', when: { field: 'resourceType', in: ['b'] } },
      ],
    });
    type Ref = { id: string; tenantId: string; resourceType: unknown; resourceId: string };
    const c = new DurableCollection<Ref>(ns, (r) => r.id, undefined, (r) => r.tenantId);
    const reads = vi.spyOn(storage, 'kvGet');
    await c.put({ id: 'ok1', tenantId: 't1', resourceType: 'a', resourceId: 'x#anchor' });
    await c.put({ id: 'ok2', tenantId: 't1', resourceType: 'b', resourceId: '#is-a-b-id' }); // `idBefore` is the a-type's rule only
    expect(reads.mock.calls.filter(([k]) => !String(k).startsWith(`hostext:${ns}:`) && !String(k).startsWith('hostextidx:'))).toEqual([]);
    await expect(c.put({ id: 'bad1', tenantId: 't1', resourceType: 'a', resourceId: '#anchor-only' })).rejects.toMatchObject({ code: 'hostext_value_schema_invalid', path: '/resourceId', keyword: 'reference-id' });
    await expect(c.put({ id: 'bad2', tenantId: 't1', resourceType: 7, resourceId: 'x' })).rejects.toMatchObject({ path: '/resourceType', keyword: 'reference-when' });
    expect(await storage.kvGet(`hostext:${ns}:bad1`)).toBeNull();
    expect(() => declareCollection('test:ref-bad', {
      owner: 'test', description: 'x', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 },
      references: [{ field: 'f', target: 'test:a', onDelete: 'cascade', when: { field: 'k', in: [] } }],
    })).toThrow(/when with no field or no values/);
  });

  it('4. a read never fails on a schema: a stored mismatch is counted and returned', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'enforce'; // even in enforce, reads only observe
    const logs = captureLogs();
    await storage.kvSet(`hostext:${NS}:legacy`, JSON.stringify({ id: 'legacy', tenantId: 't1', count: -1 }));
    const c = col();
    expect(await c.get('legacy')).toEqual({ id: 'legacy', tenantId: 't1', count: -1 });
    expect(hostExtSchemaSnapshot()).toMatchObject({ readsInvalid: 1, writesInvalid: 0 });
    expect(logs().map((l) => l.msg)).toEqual(['hostext_value_schema_invalid_read']);
  });

  it('5. off: nothing is checked or counted', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'off';
    await col().put(invalidRow('off-1'));
    expect(hostExtSchemaSnapshot()).toMatchObject({ mode: 'off', writesChecked: 0, writesInvalid: 0 });
    expect(collectionSchemaCheck(hostExtSchemaSnapshot())).toMatchObject({ status: 'info', code: 'off' });
  });

  it('6. a schema is compiled at declaration, set once, and part of the declaration', () => {
    expect(collectionDeclaration(NS)?.schema).toEqual(DECL.schema);
    expect(() => declareCollection(NS, DECL)).not.toThrow(); // identical re-declaration
    expect(() => declareCollection(NS, { ...DECL, schema: { type: 'object' } })).toThrow(/different facts/);
    expect(() => declareCollection('test:schema-broken', { ...DECL, schema: { type: 'not-a-type' } })).toThrow(/does not compile/);
  });

  it('7. the reference consumers: their real writers match their declared schemas', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'enforce';
    const { recordOwnership, setPublishedRevision } = await import('../src/host/workflowOwnership.js');
    const { recordRevision } = await import('../src/host/workflowRevisions.js');
    expect(collectionDeclaration('workflow:ownership')?.schema).toBeDefined();
    expect(collectionDeclaration('workflow:revision')?.schema).toBeDefined();
    await recordOwnership('t1', 'wf.schema', { name: 'Schema', nodeCount: 2, transient: false, authoredVia: 'test', subject: 'feat:1' });
    await recordOwnership('t1', 'wf.schema', { nodeCount: 3 }); // refresh path keeps sticky fields
    await setPublishedRevision('t1', 'wf.schema', 'abc123');
    const def: WorkflowDefinition = { workflowId: 'wf.schema', metadata: { name: 'Schema' }, nodes: [{ nodeId: 'a', typeId: 'openwop:noop' }], edges: [] };
    // recordRevision swallows a write failure and returns null, so a refused write shows here.
    expect(await recordRevision('t1', def, { createdBy: 'u1', declaredFields: ['inputs'] })).toBeTruthy();
    const snap = hostExtSchemaSnapshot();
    expect(snap.writesChecked).toBeGreaterThanOrEqual(4);
    expect(snap.writesInvalid).toBe(0);
    expect(collectionSchemaCheck(snap)).toMatchObject({ status: 'ok', code: 'clean' });
  });

  it('8. a revision writer that drifts from the schema fails under enforce: recordRevision does not swallow the refusal (review MEDIUM 3)', async () => {
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'enforce';
    const { recordRevision } = await import('../src/host/workflowRevisions.js');
    // An empty workflowId violates `workflowId: minLength 1`.
    const bad: WorkflowDefinition = { workflowId: '', nodes: [{ nodeId: 'a', typeId: 'openwop:noop' }], edges: [] };
    await expect(recordRevision('t1', bad)).rejects.toBeInstanceOf(HostExtValueSchemaError);
    // In warn mode (every live install) the same write is stored and nothing throws.
    process.env.OPENWOP_HOSTEXT_SCHEMA_MODE = 'warn';
    expect(await recordRevision('t1', bad)).toBeTruthy();
    expect(hostExtSchemaSnapshot().namespaces.find((n) => n.namespace === 'workflow:revision')?.writesInvalid).toBe(2);
  });
});
