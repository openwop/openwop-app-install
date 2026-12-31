/**
 * ADR 1227 P5 (PRV-7) — the entities (content kernel) business export, in the
 * PAGED form: one type can hold hundreds of thousands of rows (a product catalog).
 *
 * The first page holds the schema: entity types, relationship rules, taxonomies
 * and terms. Each later page holds up to `limit` rows of one type, in type-id
 * order, then key order. Every type's rows are exported, system types included
 * (CMS pages and others live here); commerce also exports its products in its
 * own shape.
 *
 * Left out: the row counters and the reverse-reference and term indexes, which
 * are derived from the rows. Read only.
 */
import type { FeatureDataPage } from '../../host/featureDataExport.js';
import { exportEntityRecordPage, exportEntitySchemaRows } from '../../host/contentKernel/entitiesService.js';
import { exportTaxonomyRows } from '../../host/contentKernel/taxonomyService.js';

interface Cursor { t: number; a?: string }
const readCursor = (c: string | undefined): Cursor | null => {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as Cursor;
    return typeof v.t === 'number' && v.t >= 0 && (v.a === undefined || typeof v.a === 'string') ? v : null;
  } catch { return null; }
};
const writeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

export async function exportEntitiesDataPage(tenantId: string, page: { cursor?: string; limit: number }): Promise<FeatureDataPage> {
  if (!tenantId) return { sections: {} };
  const schema = await exportEntitySchemaRows(tenantId);
  const typeIds = schema.types.map((t) => t.typeId).sort();
  const at = readCursor(page.cursor);
  if (!at) {
    const tax = await exportTaxonomyRows(tenantId);
    return {
      sections: { types: schema.types, relationships: schema.relationships, taxonomies: tax.taxonomies, terms: tax.terms, records: [] },
      ...(typeIds.length > 0 ? { nextCursor: writeCursor({ t: 0 }) } : {}),
    };
  }
  for (let t = at.t; t < typeIds.length; t += 1) {
    const got = await exportEntityRecordPage(tenantId, typeIds[t] as string, { limit: page.limit, ...(t === at.t && at.a ? { afterId: at.a } : {}) });
    const next: Cursor | null = got.lastId ? { t, a: got.lastId } : t + 1 < typeIds.length ? { t: t + 1 } : null;
    if (got.records.length > 0 || got.lastId) return { sections: { records: got.records }, ...(next ? { nextCursor: writeCursor(next) } : {}) };
  }
  return { sections: { records: [] } };
}
