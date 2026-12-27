/**
 * ADR 1365 D5 — what a save may not change while an organisation keeps design to its
 * designers. The rule has two halves:
 *
 *  - a section already on the page keeps every design field, in each language;
 *  - a section added to it is plain, or looks like one of the same type the site already
 *    has. Without this half, removing a section and adding it back restyles it.
 */
import { designLocked, type DesignPolicy } from '../../host/designPolicy.js';
import { designKeys } from './cmsSectionFields.js';
import type { Section, SectionType } from './cmsService.js';

type Data = Readonly<Record<string, unknown>>;
type Looked = Pick<Section, 'type' | 'data' | 'ref'>;

const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'object' && x !== null && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x)) ?? '';
}
const changedKey = (type: string, a: Data, b: Data): string | undefined => designKeys(type).find((key) => !same(a[key], b[key]));

export async function assertDesignKept(input: {
  policy: DesignPolicy;
  before: readonly Section[];
  after: readonly Section[];
  /** The same words with no design asked for, as the validator would store them. */
  plain: (type: SectionType, data: Data) => Data;
  /** Every section of the site. Read only when an added section is not plain. */
  siteSections: () => Promise<readonly Looked[]>;
}): Promise<void> {
  const { policy, before, after, plain } = input;
  if (policy.lockStructure && !same(before.map((s) => s.sectionId), after.map((s) => s.sectionId))) throw designLocked('sections');
  const stored = new Map(before.map((s) => [s.sectionId, s]));
  let site: readonly Looked[] | undefined;
  for (const s of after) {
    const was = stored.get(s.sectionId);
    const refuse = (key: string): never => { throw designLocked(key, { sectionId: s.sectionId }); };
    // A shared section's design is guarded where it is shared.
    if (!s.ref && was && !was.ref && was.type === s.type) {
      const key = changedKey(s.type, was.data as Data, s.data as Data);
      if (key) refuse(key);
    } else if (!s.ref) {
      const key = changedKey(s.type, plain(s.type, s.data as Data), s.data as Data);
      if (key) {
        site ??= await input.siteSections();
        if (!site.some((x) => !x.ref && x.type === s.type && !changedKey(s.type, x.data as Data, s.data as Data))) refuse(key);
      }
    }
    // A translation may carry the section's own choices, or what it already carried.
    for (const [locale, overlay] of Object.entries(s.localizations ?? {})) {
      const old = (was?.localizations?.[locale] ?? {}) as Data;
      const base = s.data as Data;
      const key = designKeys(s.type).find((k) => overlay[k] !== undefined && !same(overlay[k], base[k]) && !same(overlay[k], old[k]));
      if (key) refuse(key);
    }
  }
}
