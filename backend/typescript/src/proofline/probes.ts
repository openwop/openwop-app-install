/**
 * ADR 1237 P5 — generated probes against ONE booted app, from the manifest.
 *
 * The kit checks registry FACTS ("every eraser has an exporter"). The probes
 * check BEHAVIOUR those facts promise, the class adr1170 cases 8–12 and the
 * adr1191 seed-then-delete test cover by hand, but generated from the catalog
 * so a new store is probed the day it is declared:
 *
 *  - subject probe: for every store declared `erasure: 'eraser'` with PII
 *    fields, seed one synthetic row in a probe tenant whose PII fields all hold
 *    the probe subject's key; export the subject; erase the subject; then read
 *    every seeded row back (deleted, scrubbed, or SURVIVED) and export again
 *    (the after-export must carry no row naming the subject).
 *  - org probe: create an org, seed one row per declared `cascade`/`unlink`
 *    reference to it, delete the org, and read each row back (a cascade row must
 *    be gone; an unlink row must no longer hold the org id).
 *
 * The rows are SYNTHETIC: the declaration's PII or reference fields, plus every
 * field the collection's own id function, tenant function and validator read
 * (found with a recording proxy), written through the collection's own `put`.
 * A row its validator refuses is skipped and reported, never counted. An eraser
 * that also selects by a value the probe cannot guess (a `kind`, a status) can
 * still leave a row behind, so a survivor is a lead to read, not a proven leak.
 */
import { hostExtCollectionProbe, hostExtStorage } from '../host/hostExtPersistence.js';
import { __setSubjectEraserProbe, eraseSubject } from '../host/subjectErasure.js';
import { exportSubject } from '../host/subjectExport.js';
import { createOrg, deleteOrg } from '../host/accessControlService.js';
import type { HostManifest } from './manifest.js';

export const PROBE_TENANT = 'proofline-probe-tenant';
export const PROBE_SUBJECT = 'proofline-probe-subject-7f3a';

type Outcome = 'deleted' | 'scrubbed' | 'survived' | 'seed-failed';
export interface StoreProbe {
  namespace: string;
  key: string;
  outcome: Outcome;
  detail?: string;
  /** Subject probe, survivors only: what the erasure did to this store's kv rows. */
  trace?: { read: boolean; written: boolean; piiStillHolding: string[]; verdict: SurvivorVerdict; readBy: string[]; writtenBy: string[] };
}

/**
 * How a survivor is classified (ADR 1237 P5 triage):
 *  - `not-reached`: no eraser read this store's rows during the erasure: no
 *    eraser covers it (a genuine gap, or erasure reaches it some other way);
 *  - `selector-unknown`: an eraser read the store but changed nothing in it: it
 *    selects rows by a value the synthetic row does not carry (artefact), or it
 *    skips this store's rows (gap). Read the eraser;
 *  - `partial-scrub`: an eraser rewrote THIS row but declared PII fields still
 *    hold the subject: the eraser does not cover every declared PII field;
 *  - `eraser-threw`: an eraser that read the store threw before writing (most
 *    often on the synthetic row's shape: a string where it expects an array).
 */
export type SurvivorVerdict = 'not-reached' | 'selector-unknown' | 'partial-scrub' | 'eraser-threw';

/** Record which host-ext namespaces each kv call touches while `fn` runs. */
async function traceKv<T>(namespaces: readonly string[], fn: () => Promise<T>): Promise<{ value: T; read: Set<string>; written: Set<string>; wide: number; readers: Map<string, Set<string>>; writers: Map<string, Set<string>>; writtenKeys: Set<string> }> {
  const s = hostExtStorage() as unknown as Record<string, unknown>;
  const sorted = [...namespaces].sort((a, b) => b.length - a.length);
  const read = new Set<string>();
  const written = new Set<string>();
  let wide = 0;
  let current = '(none)';
  const readers = new Map<string, Set<string>>();
  const writtenKeys = new Set<string>();
  const writers = new Map<string, Set<string>>();
  __setSubjectEraserProbe((e) => { current = e; });
  const nsOf = (key: string): string | null => {
    const m = /^hostext(?:idx)?:(.*)$/.exec(key);
    if (!m) return null;
    const rest = m[1]!;
    return sorted.find((ns) => rest.startsWith(`${ns}:`) || rest === ns) ?? null;
  };
  const originals = new Map<string, unknown>();
  for (const name of Object.keys(Object.getPrototypeOf(s) ?? {}).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(s) ?? {})).concat(Object.keys(s))) {
    if (!/^kv[A-Z]/.test(name) || originals.has(name) || typeof s[name] !== 'function') continue;
    const orig = s[name] as (...a: unknown[]) => unknown;
    const isWrite = /^kv(Set|Delete|Compare|Stamp|Fill)/.test(name);
    originals.set(name, Object.prototype.hasOwnProperty.call(s, name) ? orig : undefined);
    s[name] = (...args: unknown[]) => {
      const key = args[0];
      if (typeof key === 'string') {
        const ns = nsOf(key);
        if (ns) {
          (isWrite ? written : read).add(ns);
          if (isWrite) writtenKeys.add(key);
          const by = isWrite ? writers : readers;
          by.set(ns, (by.get(ns) ?? new Set()).add(current));
        } else if (/^hostext(idx)?:?$/.test(key)) wide += 1;
      }
      return orig.apply(s, args);
    };
  }
  try { return { value: await fn(), read, written, wide, readers, writers, writtenKeys }; } finally {
    __setSubjectEraserProbe(undefined);
    for (const [name, own] of originals) { if (own === undefined) delete s[name]; else s[name] = own; }
  }
}

export interface ProbeReport {
  subject: {
    probed: number;
    skipped: Array<{ namespace: string; why: string }>;
    outcomes: Record<Outcome, number>;
    survivors: StoreProbe[];
    exportBefore: { rowCount: number; failed: number };
    exportAfter: { rowCount: number; namesSubject: boolean; failed: number };
    erase: { total: number; failed: number; failedFeatures: string[] };
  };
  org: {
    probed: number;
    skipped: Array<{ namespace: string; why: string }>;
    outcomes: Record<Outcome, number>;
    survivors: StoreProbe[];
  };
  ms: { seed: number; exportBefore: number; erase: number; readBack: number; exportAfter: number; org: number };
}

/** Set `value` at a dotted path (`owner.userId`). */
function setPath(row: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let at = row;
  for (const p of parts.slice(0, -1)) {
    const next = at[p];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) at[p] = {};
    at = at[p] as Record<string, unknown>;
  }
  at[parts.at(-1)!] = value;
}

/** The top-level fields `fn` reads from a row (a recording proxy that answers
 *  every read with a string, so a validator runs past its first check). */
function fieldsRead(fn: ((item: unknown) => unknown) | null): string[] {
  if (!fn) return [];
  const read = new Set<string>();
  const proxy = new Proxy({}, { get(_t, k) { if (typeof k === 'string') read.add(k); return typeof k === 'string' ? 'probe' : undefined; } });
  try { fn(proxy); } catch { /* the reads so far are what we need */ }
  return [...read].filter((k) => k !== 'toJSON' && k !== 'then');
}

/**
 * Write one synthetic row through the collection's OWN `put` (its key, tenant
 * marker and write metadata). Fields its id function, tenant function and
 * validator read are filled in; a declared ADR 1182 `schema` fills its required
 * fields and drops what it does not allow; `fields` (PII paths or a reference)
 * override. Returns the row key, or why the row could not be seeded.
 */
async function seed(namespace: string, n: number, fields: Record<string, string>, schema?: Record<string, unknown> | null): Promise<{ key: string } | { skip: string }> {
  const probe = hostExtCollectionProbe(namespace);
  if (!probe) return { skip: 'no live collection handle' };
  const tenantFields = new Set(fieldsRead(probe.tenantOf));
  const idFields = new Set(fieldsRead(probe.idOf));
  const row: Record<string, unknown> = { tenantId: PROBE_TENANT, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  for (const f of new Set([...fieldsRead(probe.validate), ...idFields, ...tenantFields])) {
    // `tenantId` stays the probe tenant even when only the id function reads it: a
    // row keyed `${tenantId}:…` under a made-up tenant is one no tenant's eraser can see.
    row[f] = tenantFields.has(f) || f === 'tenantId' ? PROBE_TENANT : idFields.has(f) ? `probe-${n}-${f}` : `probe-${f}`;
  }
  if (schema) fitToSchema(row, schema, new Set([...tenantFields, 'tenantId']));
  for (const [path, value] of Object.entries(fields)) setPath(row, path, value);
  if (probe.validate && probe.validate(JSON.parse(JSON.stringify(row)) as unknown) == null) return { skip: 'the collection validator refuses a synthetic row' };
  let id: string;
  try { id = probe.idOf(row); } catch (err) { return { skip: `idOf threw: ${err instanceof Error ? err.message : String(err)}` }; }
  if (typeof id !== 'string' || id.length === 0) return { skip: 'idOf gave no id for a synthetic row' };
  // A schema refusal here throws, and the caller records `seed-failed`, which both
  // probes report as a survivor. Never turn it into a skip: a store that stops
  // seeding would then drop out of the probe silently, and a missing cascade with it.
  await probe.put(row);
  return { key: `hostext:${namespace}:${id}` };
}

/** A value a JSON-schema property accepts: its const, its first enum value, or
 *  the least value of its type (an object gets its own required fields). */
function sampleFor(prop: unknown, name: string): unknown {
  const p = (prop ?? {}) as Record<string, unknown>;
  if ('const' in p) return p.const;
  if (Array.isArray(p.enum) && p.enum.length > 0) return p.enum[0];
  const type = Array.isArray(p.type) ? p.type.find((t) => t !== 'null') : p.type;
  if (type === 'integer' || type === 'number') return typeof p.minimum === 'number' ? p.minimum : 0;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  if (type === 'object') { const o: Record<string, unknown> = {}; fitToSchema(o, p, new Set()); return o; }
  // The one required string shape that `probe-…` never matches: a calendar day.
  return p.pattern === DAY_PATTERN ? '2026-01-01' : `probe-${name}`;
}
const DAY_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';

function fitsType(value: unknown, prop: unknown): boolean {
  const p = (prop ?? {}) as Record<string, unknown>;
  if ('const' in p) return value === p.const;
  if (Array.isArray(p.enum)) return p.enum.includes(value);
  const types = (Array.isArray(p.type) ? p.type : p.type === undefined ? [] : [p.type]) as string[];
  if (types.length === 0) return true;
  return types.some((t) => (t === 'integer' ? Number.isInteger(value) : t === 'array' ? Array.isArray(value)
    : t === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value)
    : t === 'null' ? value === null : typeof value === t));
}

/** Shape `row` to a top-level object schema: fill required fields, replace a
 *  value of the wrong type (never a tenant field), drop what it does not allow. */
function fitToSchema(row: Record<string, unknown>, schema: Record<string, unknown>, keep: ReadonlySet<string>): void {
  const props = (schema.properties ?? {}) as Record<string, unknown>;
  for (const [f, prop] of Object.entries(props)) {
    if (f in row && !keep.has(f) && !fitsType(row[f], prop)) row[f] = sampleFor(prop, f);
  }
  for (const f of Array.isArray(schema.required) ? schema.required as string[] : []) {
    if (!(f in row)) row[f] = sampleFor(props[f], f);
  }
  if (schema.additionalProperties === false) for (const f of Object.keys(row)) if (!(f in props)) delete row[f];
}

const empty = (): Record<Outcome, number> => ({ deleted: 0, scrubbed: 0, survived: 0, 'seed-failed': 0 });

export async function runProbes(m: HostManifest): Promise<ProbeReport> {
  const s = hostExtStorage();
  const registered = new Set(m.stores.registered);
  const now = (): number => performance.now();

  // ── subject probe ──────────────────────────────────────────────────────
  const subjectSkipped: ProbeReport['subject']['skipped'] = [];
  const seeded: StoreProbe[] = [];
  let t = now();
  for (const e of m.stores.catalog.entries) {
    const d = e.declaration;
    if (!d || d.erasure !== 'eraser') continue;
    if (!registered.has(e.namespace)) { subjectSkipped.push({ namespace: e.namespace, why: 'not registered' }); continue; }
    if (d.tenantKey === 'host-global') { subjectSkipped.push({ namespace: e.namespace, why: 'host-global' }); continue; }
    if (d.pii.length === 0) { subjectSkipped.push({ namespace: e.namespace, why: 'no PII field declared' }); continue; }
    try {
      const r = await seed(e.namespace, seeded.length, Object.fromEntries(d.pii.map((f) => [f, PROBE_SUBJECT])), d.schema);
      if ('skip' in r) subjectSkipped.push({ namespace: e.namespace, why: r.skip });
      else seeded.push({ namespace: e.namespace, key: r.key, outcome: 'survived' });
    } catch (err) {
      seeded.push({ namespace: e.namespace, key: '', outcome: 'seed-failed', detail: err instanceof Error ? err.message : String(err) });
    }
  }
  const msSeed = now() - t;

  t = now();
  const before = await exportSubject(PROBE_TENANT, PROBE_SUBJECT);
  const msExportBefore = now() - t;
  t = now();
  const traced = await traceKv(m.stores.registered, () => eraseSubject(PROBE_TENANT, PROBE_SUBJECT));
  const erased = traced.value;
  const failedNow = new Set(erased.failedFeatures);
  const msErase = now() - t;
  t = now();
  for (const p of seeded) {
    if (p.outcome === 'seed-failed') continue;
    const raw = await s.kvGet(p.key);
    p.outcome = raw === null ? 'deleted' : raw.includes(PROBE_SUBJECT) ? 'survived' : 'scrubbed';
    if (p.outcome === 'survived' && raw !== null) {
      const pii = m.stores.catalog.entries.find((e) => e.namespace === p.namespace)?.declaration?.pii ?? [];
      const row = JSON.parse(raw) as Record<string, unknown>;
      const at = (path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), row);
      const piiStillHolding = pii.filter((f) => JSON.stringify(at(f) ?? null).includes(PROBE_SUBJECT));
      const readNs = traced.read.has(p.namespace);
      const wrote = traced.writtenKeys.has(p.key);
      p.trace = { read: readNs, written: wrote, piiStillHolding, verdict: wrote ? 'partial-scrub' : [...(traced.readers.get(p.namespace) ?? [])].some((e) => failedNow.has(e)) ? 'eraser-threw' : readNs ? 'selector-unknown' : 'not-reached', readBy: [...(traced.readers.get(p.namespace) ?? [])].sort(), writtenBy: [...(traced.writers.get(p.namespace) ?? [])].sort() };
    }
  }
  const msReadBack = now() - t;
  t = now();
  const after = await exportSubject(PROBE_TENANT, PROBE_SUBJECT);
  const msExportAfter = now() - t;
  const subjectOutcomes = empty();
  for (const p of seeded) subjectOutcomes[p.outcome] += 1;

  // ── org probe ──────────────────────────────────────────────────────────
  t = now();
  const orgSkipped: ProbeReport['org']['skipped'] = [];
  const orgSeeded: Array<StoreProbe & { onDelete: string; field: string }> = [];
  const org = await createOrg({ tenantId: PROBE_TENANT, createdBy: 'proofline-probe', name: 'Proofline probe org' });
  for (const e of m.stores.catalog.entries) {
    for (const r of e.declaration?.references ?? []) {
      if (r.target !== 'access-orgs' || (r.onDelete !== 'cascade' && r.onDelete !== 'unlink')) continue;
      if (!registered.has(e.namespace)) { orgSkipped.push({ namespace: e.namespace, why: 'not registered' }); continue; }
      if (e.declaration!.tenantKey === 'host-global') { orgSkipped.push({ namespace: e.namespace, why: 'host-global' }); continue; }
      try {
        const s1 = await seed(e.namespace, 10_000 + orgSeeded.length, { [r.field]: `${r.valuePrefix ?? ''}${org.orgId}` }, e.declaration!.schema);
        if ('skip' in s1) { orgSkipped.push({ namespace: e.namespace, why: s1.skip }); continue; }
        orgSeeded.push({ namespace: e.namespace, field: r.field, onDelete: r.onDelete, key: s1.key, outcome: 'survived' });
      } catch (err) {
        orgSeeded.push({ namespace: e.namespace, field: r.field, onDelete: r.onDelete, key: '', outcome: 'seed-failed', detail: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  for (const h of m.orgDelete.hooks) {
    const keyed = h.keyedByOrg === true ? h.collections ?? [] : Array.isArray(h.keyedByOrg) ? h.keyedByOrg : [];
    for (const c of keyed) orgSkipped.push({ namespace: c, why: `org id is in the row key (${h.id}); key shape is not declared` });
  }
  const deleted = await deleteOrg(org.orgId);
  for (const p of orgSeeded) {
    if (p.outcome === 'seed-failed') continue;
    const raw = await s.kvGet(p.key);
    p.outcome = raw === null ? 'deleted' : raw.includes(org.orgId) ? 'survived' : 'scrubbed';
    if (p.onDelete === 'cascade' && p.outcome === 'scrubbed') p.detail = 'cascade reference kept its row (org id cleared)';
  }
  if (deleted.blocked) orgSkipped.push({ namespace: '(deleteOrg)', why: `refused: ${deleted.blocked.rows} refuse-guarded rows` });
  const msOrg = now() - t;
  const orgOutcomes = empty();
  for (const p of orgSeeded) orgOutcomes[p.outcome] += 1;

  const afterText = JSON.stringify(after.parts);
  return {
    subject: {
      probed: seeded.length,
      skipped: subjectSkipped,
      outcomes: subjectOutcomes,
      survivors: seeded.filter((p) => p.outcome === 'survived' || p.outcome === 'seed-failed'),
      exportBefore: { rowCount: before.rowCount, failed: before.failed },
      exportAfter: { rowCount: after.rowCount, namesSubject: afterText.includes(PROBE_SUBJECT), failed: after.failed },
      erase: { total: erased.total, failed: erased.failed, failedFeatures: erased.failedFeatures },
    },
    org: {
      probed: orgSeeded.length,
      skipped: orgSkipped,
      outcomes: orgOutcomes,
      survivors: orgSeeded.filter((p) => p.outcome !== 'deleted' && !(p.onDelete === 'unlink' && p.outcome === 'scrubbed')).map(({ namespace, key, outcome, detail, field, onDelete }) => ({ namespace, key, outcome, detail: detail ?? `${onDelete} via ${field}` })),
    },
    ms: { seed: msSeed, exportBefore: msExportBefore, erase: msErase, readBack: msReadBack, exportAfter: msExportAfter, org: msOrg },
  };
}
