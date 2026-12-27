/**
 * ADR 1370 D2 — what a public page needs to know about an image it shows: its pixel
 * size and the smaller copies that exist. The media library answers (it registers here),
 * so page drawing needs no import of it.
 */
export interface MediaImageFacts { width: number; height: number; /** Widths of the smaller copies, ascending. */ copies: number[] }
type Lookup = (tenantId: string, token: string) => Promise<MediaImageFacts | null>;

let lookup: Lookup | null = null;
export function registerMediaImageFacts(fn: Lookup): void { lookup = fn; }

/** The facts of each token that has them. A failed read leaves an image as it was. */
export async function mediaImageFacts(tenantId: string, tokens: readonly string[]): Promise<Map<string, MediaImageFacts>> {
  const out = new Map<string, MediaImageFacts>();
  const read = lookup;
  if (!read) return out;
  await Promise.all([...new Set(tokens)].map(async (token) => {
    const facts = await read(tenantId, token).catch(() => null);
    if (facts) out.set(token, facts);
  }));
  return out;
}
