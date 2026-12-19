/**
 * ADR 0946 P1 (D2/D3) — copy similarity, moved from the campaign-channels pack
 * so there is ONE implementation. Packs read a generated copy
 * (`scripts/gen-content-rules.mjs` transpiles this file); edit here, then
 * regenerate.
 *
 * Token-set Jaccard over lowercase word sets: a deterministic stand-in for
 * embedding cosine (ADR 0355 correction) that needs no provider. Pure, so it
 * is replay-safe. This module must stay import-free: it is copied into packs.
 */

export interface NearDuplicatePair {
  a: number;
  b: number;
  similarity: number;
}

/** Pairs of texts whose token-set Jaccard similarity is at least `threshold`. */
export function findNearDuplicates(texts: unknown[], threshold = 0.8): NearDuplicatePair[] {
  const sets = texts.map((t) => new Set(String(t ?? '').toLowerCase().match(/[a-z0-9']+/g) ?? []));
  const pairs: NearDuplicatePair[] = [];
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      const a = sets[i];
      const b = sets[j];
      if (a.size === 0 || b.size === 0) continue;
      let inter = 0;
      for (const w of a) if (b.has(w)) inter += 1;
      const jaccard = inter / (a.size + b.size - inter);
      if (jaccard >= threshold) pairs.push({ a: i, b: j, similarity: Math.round(jaccard * 100) / 100 });
    }
  }
  return pairs;
}

/** How many of `total` texts are distinct once near-duplicates are counted as one
 *  (Campaign Studio GEN-11): duplicates are grouped transitively, so A≈B and B≈C is
 *  one text, not two. */
export function distinctTextCount(total: number, pairs: NearDuplicatePair[]): number {
  const parent = Array.from({ length: Math.max(0, total) }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    return r;
  };
  let groups = parent.length;
  for (const p of pairs) {
    if (!(p.a >= 0 && p.b >= 0 && p.a < parent.length && p.b < parent.length)) continue;
    const ra = find(p.a);
    const rb = find(p.b);
    if (ra !== rb) { parent[ra] = rb; groups -= 1; }
  }
  return groups;
}

/**
 * Campaign Studio GEN-11 — stock phrases that make copy read as written by nobody
 * in particular. A maintained list, English only: add a phrase here (lower case,
 * plain apostrophes, spaces for hyphens), then regenerate the pack copy.
 *
 * Multi-word phrases and a few coined words only. Ordinary words a real product
 * may need ("robust", "seamless", "leverage") are left out on purpose: a list that
 * flags honest copy gets ignored.
 */
export const GENERIC_PHRASES: readonly string[] = [
  "in today's fast paced world",
  "in today's digital landscape",
  "in today's competitive landscape",
  'in the ever evolving',
  'ever changing landscape',
  'game changer',
  'game changing',
  'unlock the power',
  'unlock your potential',
  'unlock the full potential',
  'harness the power',
  'take it to the next level',
  'take your business to the next level',
  'cutting edge',
  'state of the art',
  'best in class',
  'world class',
  'one stop shop',
  'look no further',
  "we've got you covered",
  'like never before',
  'say goodbye to',
  'revolutionize the way',
  'supercharge your',
  'elevate your',
  'navigate the complexities',
  'a testament to',
  'rich tapestry',
  'delve into',
  'paradigm shift',
  'at the end of the day',
  'seamlessly integrates',
  'empower your team',
  'solution for all your',
];

export interface GenericPhraseHit {
  phrase: string;
  /** How many times it occurs across all the texts. */
  count: number;
}

/** Lower case, plain apostrophes, hyphens and dashes as spaces, single spaces. */
function plainWords(text: unknown): string {
  return String(text ?? '').toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[-\u2010-\u2015]/g, ' ').replace(/\s+/g, ' ');
}

/** The stock phrases found in `texts`, whole words only, most frequent first (list
 *  order breaks a tie). Pure, so it is replay-safe. */
export function findGenericPhrases(texts: unknown[], phrases: readonly string[] = GENERIC_PHRASES): GenericPhraseHit[] {
  const plain = texts.map(plainWords);
  const hits: Array<GenericPhraseHit & { at: number }> = [];
  phrases.forEach((phrase, at) => {
    const needle = plainWords(phrase).trim();
    if (!needle) return;
    const re = new RegExp(`(?<![a-z0-9'])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9'])`, 'g');
    let count = 0;
    for (const t of plain) count += (t.match(re) ?? []).length;
    if (count > 0) hits.push({ phrase, count, at });
  });
  return hits.sort((a, b) => b.count - a.count || a.at - b.at).map(({ phrase, count }) => ({ phrase, count }));
}
