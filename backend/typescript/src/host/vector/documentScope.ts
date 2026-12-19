/**
 * ADR 1250 D3 — the optional `documentIds` argument of a vector query.
 *
 * A caller that must search only part of a namespace (the knowledge base's folder and tag
 * filter) names the documents whose rows may be compared. Every backend applies it BEFORE it
 * ranks and cuts to `topK`; applying it to the returned page instead would hand back a short
 * or empty page whenever the wanted rows rank below the cut.
 *
 * The rows are matched on `metadata.documentId`, which every knowledge vector has always
 * carried, so rows written before ADR 1250 match too. A row without one never matches.
 */

/** `undefined` = no restriction. An EMPTY list is a restriction that nothing satisfies. A
 *  present value of any other shape throws: ignoring it would search the whole namespace. */
export function readDocumentIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((id): id is string => typeof id === 'string')) {
    throw Object.assign(new Error('vector.query: documentIds must be an array of strings.'), { code: 'vector_document_ids_invalid' });
  }
  return raw;
}

/** The in-process half: the rows of `rows` that belong to one of `documentIds`. */
export function rowsInDocuments<T extends { metadata?: Record<string, unknown> }>(rows: readonly T[], documentIds: readonly string[] | undefined): readonly T[] {
  if (documentIds === undefined) return rows;
  const wanted = new Set(documentIds);
  return rows.filter((r) => {
    const id = r.metadata?.documentId;
    return typeof id === 'string' && wanted.has(id);
  });
}
