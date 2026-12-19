/**
 * ADR 1184 (WS13 VEC-2) — every vector records the embedder that produced it, and a
 * query never compares vectors from different embedders.
 *
 * Two vectors are only comparable when the same model produced them at the same width.
 * pgvector already refuses a width mismatch (`vector(N)`); nothing refused two models
 * at the SAME width, so a query embedded by model A ranked rows written by model B as if
 * the numbers meant the same thing. The result is plausible-looking noise, not an error.
 *
 * The identity is `<provider>:<model>@<dim>` plus `#<version>` when the provider's
 * vectors changed under the same model id (ADR 0904 D2 `embedVersion`). It is built from
 * the provider NAME, the model NAME and the width only — never a credential, a key
 * reference or a tenant id — so it is safe to store beside every row and to log.
 *
 * The rule every backend applies (memory, durable and pgvector share it):
 *  - a row written with an id is returned only to a query carrying the SAME id;
 *  - a row written without one (`legacy`: written before ADR 1184, or by a caller that
 *    does not know its embedder, such as a pack) is returned to a stamped query ONLY
 *    while the namespace holds no stamped row at all — the migration window. The first
 *    stamped write ends the window for that namespace;
 *  - a query without an id sees legacy rows only, never a stamped one;
 *  - a stamped query reports `reembedNeeded: true` whenever the namespace holds any row
 *    it cannot vouch for (legacy, or another embedder's).
 */

import { LOCAL_EMBEDDING_MODEL } from '../../aiProviders/localEmbedding.js';

export interface EmbedderIdentity {
  /** The provider name (`local`, `openai`, `google`, `host-google`, …). Never a key. */
  provider: string;
  /** The model name the vectors came from. */
  model: string;
  /** The vector width. */
  dim: number;
  /** Set when the provider's vectors changed under the same model id. */
  version?: string;
}

export const EMBEDDER_ID_MAX_LENGTH = 256;
/** Printable ASCII without spaces: an id is a key, not prose. */
const EMBEDDER_ID_SHAPE = /^[\x21-\x7e]+$/;

/** A component with a space or a non-ASCII character is percent-encoded, so a model
 *  name never makes the id invalid and two different names never collapse to one. */
const part = (v: string): string => v.replace(/[^\x21-\x7e]|%/gu, (c) => encodeURIComponent(c));

export function formatEmbedderId(identity: EmbedderIdentity): string {
  const dim = Number(identity.dim);
  if (!Number.isInteger(dim) || dim < 1) throw invalid('the embedder width must be a positive integer');
  const id = `${part(identity.provider)}:${part(identity.model)}@${dim}${identity.version ? `#${part(identity.version)}` : ''}`;
  return readEmbedderId(id) as string;
}

/** The deterministic local hash embedder (`embedText`) at width `dim`. */
export function localEmbedderId(dim: number): string {
  return formatEmbedderId({ provider: 'local', model: LOCAL_EMBEDDING_MODEL, dim });
}

/** ADR 1225 D1 (VEC-5) — whether an embedder's vectors carry MEANING or only words.
 *  `local-hash-v1` is feature hashing (`aiProviders/localEmbedding.ts`): a token hashes
 *  to a bucket, so cosine tracks word overlap — a keyword signal stored as a vector.
 *  Every other provider (BYOK `openai`/`google`/`cohere`, the operator's `host-<provider>`)
 *  is a learned model. The answer is the id's provider, so the KB quality report, the
 *  page chip and anything else that labels search read ONE function. */
export function embedderIsSemantic(embedderId: string): boolean {
  const id = readEmbedderId(embedderId) as string;
  const colon = id.indexOf(':');
  const provider = colon < 0 ? id : id.slice(0, colon);
  return provider !== 'local';
}

/** Validate an `embedderId` argument. Absent (undefined/null) means "legacy caller". */
export function readEmbedderId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > EMBEDDER_ID_MAX_LENGTH || !EMBEDDER_ID_SHAPE.test(raw)) {
    throw invalid(`embedderId must be 1-${EMBEDDER_ID_MAX_LENGTH} printable characters without spaces`);
  }
  return raw;
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'vector_embedder_id_invalid' });
}

/** The rows a query may compare against, per the rule in the module header. */
export function selectComparable<T extends { embedderId?: string }>(
  entries: Iterable<T>,
  queryEmbedderId: string | undefined,
): { eligible: T[]; reembedNeeded: boolean } {
  const all = [...entries];
  if (queryEmbedderId === undefined) {
    return { eligible: all.filter((e) => e.embedderId === undefined), reembedNeeded: false };
  }
  const anyStamped = all.some((e) => e.embedderId !== undefined);
  const eligible = all.filter((e) => e.embedderId === queryEmbedderId || (!anyStamped && e.embedderId === undefined));
  const reembedNeeded = all.some((e) => e.embedderId !== queryEmbedderId);
  return { eligible, reembedNeeded };
}
