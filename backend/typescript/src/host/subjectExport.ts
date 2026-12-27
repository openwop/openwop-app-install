/**
 * ADR 1170 — subject access export: hand a person a copy of the data the app
 * holds about them (GDPR Art. 15 right of access, Art. 20 portability).
 *
 * The mirror of `subjectErasure.ts`. A feature that keeps rows keyed by a person
 * registers a READ-ONLY `SubjectExporter` beside its `SubjectEraser`;
 * `exportSubject` resolves the subject to every linked key with the SAME
 * resolvers the erasure fan-out uses (so an export reaches exactly the data an
 * erasure would delete), calls every exporter once per key, and returns one
 * document with a per-exporter outcome.
 *
 * Honesty rules, copied from the erasure seam because they were learned there:
 *  - an exporter that throws or times out is COUNTED and NAMED (`failed`,
 *    `failedExporters`), never dropped, so a partial export cannot read as whole;
 *  - a resolver failure counts too (linked-key data was never enumerated);
 *  - `foundNothing` is reported, never folded into success;
 *  - coverage is measurable: an exporter declares which erasers it mirrors, and
 *    `subjectExportCoverage()` names every registered eraser no exporter covers.
 *
 * Contract every exporter MUST keep:
 *  - READ ONLY: lists rows; never writes, emits a mutation event, starts a run or
 *    calls a model;
 *  - TENANT-SCOPED to the `tenantId` it is given;
 *  - the subject's OWN data only (rows they authored, or that describe them),
 *    never another person's;
 *  - no secrets. `scrubSecrets` drops credential-shaped fields as a second line
 *    of defence, and reports how many it dropped, but an exporter should never
 *    return them in the first place.
 */
import { createLogger } from '../observability/logger.js';
import { excludedSubjectErasers, registeredSubjectEraserIds, resolveLinkedSubjectKeys, runUnderExportRequest } from './subjectErasure.js';
import { recordEntry } from './tracegateEntry.js';
import { fnKey, noteTestWipe, restoreArrayUnion, restoreMapUnion } from './testWipes.js';

const log = createLogger('host.subjectExport');

/** Named sections of plain rows, e.g. `{ feedback: [...] }`. */
export type SubjectExportSections = Record<string, readonly unknown[]>;

/** One feature's read-only exporter, called once per linked subject key. */
export type SubjectExporter = (tenantId: string, subjectKey: string) => Promise<SubjectExportSections>;

export interface SubjectExporterOptions {
  /** Ids (function names) of the `SubjectEraser`s this exporter mirrors: the
   *  data it returns is the data those erasers delete. Drives coverage. */
  mirrors?: readonly string[];
}

interface Registered {
  fn: SubjectExporter;
  mirrors: readonly string[];
}

const exporters: Registered[] = [];

/** Register a subject exporter. Idempotent by reference. Must be a NAMED
 *  function: the name is the id reported in `failedExporters` (WF-CONS-2). */
export function registerSubjectExporter(fn: SubjectExporter, opts: SubjectExporterOptions = {}): void {
  if (!fn.name) throw new Error('registerSubjectExporter requires a NAMED function (its name is the id an operator sees).');
  if (exporters.some((e) => e.fn === fn)) return;
  exporters.push({ fn, mirrors: [...(opts.mirrors ?? [])] });
}

export function registeredSubjectExporterIds(): string[] {
  recordEntry('manifest:dsar', '*');
  return exporters.map((e) => e.fn.name);
}

/** Eraser id -> why it has no per-person export (ADR 1170 P2). */
const exemptions = new Map<string, string>();

/**
 * Declare that a registered eraser has no per-person export shape, with the
 * reason an operator reads in the coverage report (for example: it is not keyed
 * by the subject, or it ignores the tenant). An exempt eraser is not counted as
 * uncovered, but it is listed with its reason, never hidden. Not a way to skip
 * work: an eraser whose rows ARE the person's gets an exporter.
 */
export function declareSubjectExportExempt(eraserId: string, reason: string): void {
  if (!eraserId) throw new Error('declareSubjectExportExempt requires an eraser id.');
  if (!reason.trim()) throw new Error(`declareSubjectExportExempt(${eraserId}) requires a non-empty reason.`);
  exemptions.set(eraserId, reason.trim());
}

/**
 * Which registered erasers have a mirroring exporter. `uncovered` is the list of
 * erasers whose data a subject can have deleted but cannot see first. ADR 1170
 * pins its length with a ratchet that only goes down. `exempt` lists erasers
 * declared to have no per-person export, with the reason; `unknownExemptions`
 * names an exemption whose eraser is not registered (a typo or a removed
 * eraser), which must stay empty.
 */
export function subjectExportCoverage(): {
  erasers: number; covered: string[]; uncovered: string[];
  exempt: { eraser: string; reason: string }[]; unknownExemptions: string[];
} {
  recordEntry('manifest:dsar', '*');
  const mirrored = new Set(exporters.flatMap((e) => e.mirrors));
  const ids = [...new Set(registeredSubjectEraserIds())].sort();
  const registered = new Set(ids);
  return {
    erasers: ids.length,
    covered: ids.filter((id) => mirrored.has(id)),
    uncovered: ids.filter((id) => !mirrored.has(id) && !exemptions.has(id)),
    exempt: ids.filter((id) => !mirrored.has(id) && exemptions.has(id)).map((id) => ({ eraser: id, reason: exemptions.get(id) ?? '' })),
    unknownExemptions: [...exemptions.keys()].filter((id) => !registered.has(id)).sort(),
  };
}

/** Field names that hold credentials or session material. Matched exactly,
 *  case-insensitively, so `tokenCount` or `passwordUpdatedAt` survive. */
const SECRET_FIELDS = new Set([
  'password', 'passwordhash', 'secret', 'clientsecret', 'apikey', 'accesstoken', 'refreshtoken', 'idtoken', 'token',
  'tokenhash', 'credential', 'credentials', 'privatekey', 'sessionepoch', 'revokedfamilies', 'signingsecret', 'webhooksecret',
]);

/** Deep-copy `value` without credential-shaped fields. Returns the copy and how
 *  many fields were dropped. */
export function scrubSecrets(value: unknown): { value: unknown; dropped: number } {
  let dropped = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 20 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_FIELDS.has(k.toLowerCase())) { dropped += 1; continue; }
      out[k] = walk(x, depth + 1);
    }
    return out;
  };
  return { value: walk(value, 0), dropped };
}

export class SubjectExporterTimeoutError extends Error {
  constructor(readonly exporter: string, readonly timeoutMs: number) {
    super(`subject exporter ${exporter} did not answer within ${timeoutMs} ms`);
    this.name = 'SubjectExporterTimeoutError';
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SubjectExporterTimeoutError(name, ms)), ms); });
  return Promise.race([p, t]).finally(() => { if (timer) clearTimeout(timer); });
}

/** Default per-exporter budget, per key. `OPENWOP_SUBJECT_EXPORT_TIMEOUT_MS` overrides. */
export const SUBJECT_EXPORT_TIMEOUT_MS = 15_000;
/** Rows kept per section; anything past it is reported as `truncated`. */
export const SUBJECT_EXPORT_MAX_ROWS = 10_000;

export interface SubjectExportPart {
  exporter: string;
  ok: boolean;
  sections: Record<string, unknown[]>;
  rowCount: number;
  /** Sections cut at `SUBJECT_EXPORT_MAX_ROWS`. */
  truncated: string[];
  error?: string;
}

export interface SubjectExportResult {
  version: 1;
  generatedAt: string;
  /** The export covers the given tenant only, like erasure does. */
  tenantScope: 'this-tenant-only';
  tenantId: string;
  keysResolved: number;
  resolverFailures: number;
  parts: SubjectExportPart[];
  total: number;
  failed: number;
  failedExporters: string[];
  rowCount: number;
  /** Credential-shaped fields dropped by `scrubSecrets`. */
  secretFieldsDropped: number;
  /** True when every exporter answered and none returned a row. */
  foundNothing: boolean;
  /** ADR 0586 D6 correction (ADR 0366) — the erasers, and so the exporters that
   *  mirror them, this BUILD does not contain: no module of their feature is in
   *  the bundle, so no store of theirs exists here. The same build-measured list
   *  the erasure fan-out reports; always empty on the default build. */
  excludedErasers: string[];
}

/**
 * Export everything the registered exporters hold about `subjectKey` in
 * `tenantId`. Never throws for an exporter's failure; reports it.
 */
export async function exportSubject(
  tenantId: string,
  subjectKey: string,
  opts: { timeoutMs?: number; maxRows?: number; now?: () => Date } = {},
): Promise<SubjectExportResult> {
  // ADR 1245 D5 — record which key was requested, so a resolver or exporter handed a
  // key derived along the way can tell it from the address a person named.
  return runUnderExportRequest(tenantId, subjectKey, () => exportSubjectUnderRequest(tenantId, subjectKey, opts));
}

async function exportSubjectUnderRequest(
  tenantId: string,
  subjectKey: string,
  opts: { timeoutMs?: number; maxRows?: number; now?: () => Date },
): Promise<SubjectExportResult> {
  const timeoutMs = opts.timeoutMs ?? (Number(process.env.OPENWOP_SUBJECT_EXPORT_TIMEOUT_MS) || SUBJECT_EXPORT_TIMEOUT_MS);
  const maxRows = opts.maxRows ?? SUBJECT_EXPORT_MAX_ROWS;
  const { keys, resolverFailures } = await resolveLinkedSubjectKeys(tenantId, subjectKey);
  let secretFieldsDropped = 0;
  const parts: SubjectExportPart[] = [];
  for (const { fn } of exporters) {
    const part: SubjectExportPart = { exporter: fn.name, ok: true, sections: {}, rowCount: 0, truncated: [] };
    const seen = new Map<string, Set<string>>();
    for (const key of keys) {
      try {
        const sections = await withTimeout(Promise.resolve(fn(tenantId, key)), timeoutMs, fn.name);
        for (const [name, rows] of Object.entries(sections ?? {})) {
          const into = (part.sections[name] ??= []);
          const dedupe = seen.get(name) ?? new Set<string>();
          seen.set(name, dedupe);
          for (const row of rows) {
            const { value, dropped } = scrubSecrets(row);
            secretFieldsDropped += dropped;
            // The same row reached through two linked keys is one row.
            const sig = JSON.stringify(value);
            if (dedupe.has(sig)) continue;
            dedupe.add(sig);
            if (into.length >= maxRows) { if (!part.truncated.includes(name)) part.truncated.push(name); continue; }
            into.push(value);
          }
        }
      } catch (err) {
        part.ok = false;
        part.error = err instanceof SubjectExporterTimeoutError ? 'timeout' : 'failed';
        log.error(err instanceof SubjectExporterTimeoutError ? 'subject_exporter_timeout' : 'subject_exporter_failed', {
          tenantId, exporter: fn.name, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    part.rowCount = Object.values(part.sections).reduce((n, rows) => n + rows.length, 0);
    parts.push(part);
  }
  const failedExporters = parts.filter((p) => !p.ok).map((p) => p.exporter);
  for (let i = 0; i < resolverFailures; i += 1) failedExporters.push('identity-link-resolution');
  const failed = failedExporters.length;
  const rowCount = parts.reduce((n, p) => n + p.rowCount, 0);
  if (failed > 0) log.warn('subject_export_incomplete', { tenantId, failed, failedExporters });
  return {
    version: 1,
    generatedAt: (opts.now?.() ?? new Date()).toISOString(),
    tenantScope: 'this-tenant-only',
    tenantId,
    keysResolved: keys.size,
    resolverFailures,
    parts,
    total: parts.length,
    failed,
    failedExporters,
    rowCount,
    secretFieldsDropped,
    foundNothing: failed === 0 && rowCount === 0,
    excludedErasers: excludedSubjectErasers(),
  };
}

/** Test seam. */
export function __resetSubjectExporters(): void {
  const saved = [...exporters];
  const savedExemptions = new Map(exemptions);
  noteTestWipe('subjectExporters', () => { restoreArrayUnion(exporters, saved, (e) => fnKey(e.fn)); restoreMapUnion(exemptions, savedExemptions); });
  exporters.length = 0;
  exemptions.clear();
}

/** ADR 1237 E3 — every registered exporter with the erasers it mirrors, and every
 *  exemption, for the host manifest. Read-only copies. */
export function listSubjectExporters(): { exporters: Array<{ id: string; mirrors: string[] }>; exemptions: Array<{ eraser: string; reason: string }> } {
  recordEntry('manifest:dsar', '*');
  return {
    exporters: exporters.map((e) => ({ id: e.fn.name, mirrors: [...e.mirrors] })),
    exemptions: [...exemptions].map(([eraser, reason]) => ({ eraser, reason })),
  };
}
