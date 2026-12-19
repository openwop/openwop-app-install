/**
 * CAT-11 (ADR 1169/1170) — re-attribute a subject's ACTOR fields on org rows.
 *
 * Batch 11 of the data catalog found org business records (a funnel, a merch
 * rule, a CAD mesh, a promotion policy) that name the member who created or
 * last edited them and that no subject eraser reaches. Deleting such a row on
 * one member's erasure would destroy the workspace's configuration, so the
 * ADR 0464 outcome is ANONYMIZE: each actor field that holds a spelling of the
 * subject's key becomes `ERASED_USER_REF`, and every other field is kept.
 *
 * The two helpers here are the one shape those erasers and their access-export
 * mirrors share, so an eraser and its exporter cannot disagree about which rows
 * name the person:
 *  - `rowsNamingSubject` picks the rows where a listed field equals a key form;
 *  - `reattributeSubjectActors` rewrites those fields, compare-and-swap per row,
 *    re-reading and retrying a lost race, and throws when a row still names the
 *    subject after the last attempt (a throw is how the fan-out counts an
 *    incomplete eraser).
 *
 * Only top-level string fields are handled; a feature with nested actor fields
 * writes its own walk.
 */
import type { DurableCollection } from './hostExtPersistence.js';
import { ERASED_USER_REF } from './subjectErasureRedaction.js';
import { subjectEraserRowGuard, type SubjectEraserRowGuard } from './subjectErasure.js';

const ATTEMPTS = 5;

/** The row's listed fields that hold a form of the subject. */
function matchedFields<T extends object>(row: T, fields: readonly (keyof T & string)[], forms: ReadonlySet<string>): (keyof T & string)[] {
  return fields.filter((f) => {
    const v: unknown = row[f];
    return typeof v === 'string' && v !== ERASED_USER_REF && forms.has(v);
  });
}

/** Rows in which at least one of `fields` equals a form of the subject. */
export function rowsNamingSubject<T extends object>(rows: readonly T[], fields: readonly (keyof T & string)[], forms: ReadonlySet<string>): T[] {
  return rows.filter((r) => matchedFields(r, fields, forms).length > 0);
}

/**
 * Apply `rewrite` to each row, compare-and-swap, re-reading and retrying a lost
 * race. `rewrite` returns the next row, or null when the row no longer needs a
 * change (which also ends the retry). Returns the rows changed. Shared by the
 * actor re-attribution below and by free-text scrubs that follow the same rules.
 *
 * ADR 1237 P5 — one row never stops the rest. A row whose `rewrite` throws (a
 * malformed row) or that still needs a change after the last attempt is a
 * FAILED row; every other row is still rewritten. With the eraser's `guard`,
 * failed rows are recorded there and the eraser's later stores still run (it
 * calls `guard.done()` at its end). Without one, this throws after the last row.
 */
export async function rewriteRowsWithCas<T extends object>(
  collection: DurableCollection<T>,
  idOf: (row: T) => string,
  rows: readonly T[],
  rewrite: (row: T) => T | null,
  label: string,
  guard?: SubjectEraserRowGuard,
): Promise<number> {
  const own = guard ?? subjectEraserRowGuard(label);
  let touched = 0;
  for (const listed of rows) {
    await own.row(async () => {
      let cur: T | null = listed;
      for (let attempt = 0; attempt < ATTEMPTS && cur; attempt += 1) {
        const next = rewrite(cur);
        if (!next) return;
        if (await collection.compareAndSwap(cur, next)) { touched += 1; return; }
        cur = await collection.get(idOf(listed));
      }
      // deleted meanwhile: nothing left naming the subject
      if (cur) own.fail(idOf(listed), `${label}: 1 row(s) still name the subject after ${ATTEMPTS} attempts`);
    }, idOf(listed));
  }
  if (!guard) own.done();
  return touched;
}

/**
 * Re-attribute every matching field of every matching row to `ERASED_USER_REF`.
 * `rows` is the caller's tenant-scoped read; `idOf` is the collection's id
 * function (used to re-read a row after a lost race). Returns the rows changed.
 * Idempotent: a re-attributed field never matches again.
 */
export async function reattributeSubjectActors<T extends object>(
  collection: DurableCollection<T>,
  idOf: (row: T) => string,
  rows: readonly T[],
  fields: readonly (keyof T & string)[],
  forms: ReadonlySet<string>,
  label: string,
): Promise<number> {
  return rewriteRowsWithCas(collection, idOf, rowsNamingSubject(rows, fields, forms), (cur) => {
    const hit = matchedFields(cur, fields, forms);
    if (hit.length === 0) return null;
    const next: T = { ...cur };
    for (const f of hit) Object.assign(next, { [f]: ERASED_USER_REF });
    return next;
  }, label);
}

/** What an exporter shows in place of ANOTHER person's id in an actor field. */
export const OTHER_PARTICIPANT = 'other-participant';

/**
 * The access-export mirror of `reattributeSubjectActors`: the same rows, with
 * each listed actor field that names someone else replaced by
 * `OTHER_PARTICIPANT`, then passed through `project` (which picks the fields a
 * person is shown; defaults to the whole row). Read only.
 */
export function exportRowsNamingSubject<T extends object>(
  rows: readonly T[],
  fields: readonly (keyof T & string)[],
  forms: ReadonlySet<string>,
  project: (row: T) => Record<string, unknown> = (r) => Object.fromEntries(Object.entries(r)),
): Record<string, unknown>[] {
  return rowsNamingSubject(rows, fields, forms).map((r) => {
    const out = project(r);
    for (const f of fields) {
      const v = out[f];
      if (typeof v === 'string' && !forms.has(v)) out[f] = OTHER_PARTICIPANT;
    }
    return out;
  });
}
