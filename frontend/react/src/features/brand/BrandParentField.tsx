/**
 * Campaign Studio BRD-09 (part) — choose a brand's parent and see the rules it
 * inherits.
 *
 * The server has stored a parent brand and added the parent chain's banned and
 * avoid phrases to every check since ADR 0354; no screen could set a parent or
 * show what came from it.
 *
 * The two helpers mirror the server (`assertParentInOrg`,
 * `resolveEffectiveBrandRules`): same organisation only, no cycles, and a chain
 * of at most five brands counting this one. The server still decides; this is
 * what the page offers and displays.
 */
import { useTranslation } from 'react-i18next';
import { SelectField } from '../../ui/Field.js';
import type { Brand } from './brandClient.js';

/** The server's chain limit, counting the brand itself. */
export const PARENT_CHAIN_MAX = 5;

/**
 * Brands that may be offered as the parent of `brandId` (undefined for a new
 * brand): active brands of the same organisation, never the brand itself and
 * never one of its descendants, which would make a cycle. The current parent is
 * always kept in the list, even if archived, so the field shows the truth.
 */
export function parentChoices(brands: Brand[], orgId: string, brandId: string | undefined, currentParentId: string): Brand[] {
  const byId = new Map(brands.map((b) => [b.id, b]));
  const descendsFromSelf = (b: Brand): boolean => {
    if (!brandId) return false;
    const seen = new Set<string>();
    let cur = b.parentBrandId;
    while (cur && !seen.has(cur)) {
      if (cur === brandId) return true;
      seen.add(cur);
      cur = byId.get(cur)?.parentBrandId;
    }
    return false;
  };
  return brands
    .filter((b) => b.orgId === orgId && b.id !== brandId && !descendsFromSelf(b) && (b.status === 'active' || b.id === currentParentId))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface InheritedPhrase { phrase: string; from: string }
export interface InheritedRules { banned: InheritedPhrase[]; avoid: InheritedPhrase[]; unknownParent: boolean }

/**
 * The phrases a brand with this parent inherits, each with the nearest brand it
 * comes from. Additive up the chain; stops at another organisation, at a cycle,
 * and after four ancestors.
 */
export function inheritedRules(brands: Brand[], orgId: string, parentId: string): InheritedRules {
  const byId = new Map(brands.map((b) => [b.id, b]));
  const banned = new Map<string, string>();
  const avoid = new Map<string, string>();
  const seen = new Set<string>();
  let cur: string | undefined = parentId || undefined;
  let unknownParent = false;
  for (let depth = 1; cur && depth < PARENT_CHAIN_MAX && !seen.has(cur); depth += 1) {
    seen.add(cur);
    const b = byId.get(cur);
    if (!b) { unknownParent = depth === 1; break; }
    if (b.orgId !== orgId) break;
    for (const ph of b.keyPhrases.bannedPhrases) if (!banned.has(ph)) banned.set(ph, b.name);
    for (const rule of b.channelVoiceRules) for (const ph of rule.avoidPhrases ?? []) if (!avoid.has(ph)) avoid.set(ph, b.name);
    cur = b.parentBrandId;
  }
  const rows = (m: Map<string, string>): InheritedPhrase[] => [...m].map(([phrase, from]) => ({ phrase, from }));
  return { banned: rows(banned), avoid: rows(avoid), unknownParent };
}

export function BrandParentField({ brands, orgId, brandId, value, onChange }: {
  brands: Brand[]; orgId: string; brandId: string | undefined; value: string; onChange: (parentBrandId: string) => void;
}): JSX.Element | null {
  const { t } = useTranslation('brand');
  const choices = parentChoices(brands, orgId, brandId, value);
  // Nothing to choose and nothing set: the field would be a dead control.
  if (choices.length === 0 && !value) return null;
  const rules = inheritedRules(brands, orgId, value);
  const known = choices.some((b) => b.id === value);
  return (
    <div data-testid="brand-parent">
      <SelectField label={t('fieldParent')} help={t('fieldParentHelp')} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('parentNone')}</option>
        {value && !known ? <option value={value}>{t('parentUnknown')}</option> : null}
        {choices.map((b) => <option key={b.id} value={b.id}>{b.status === 'archived' ? t('parentArchived', { name: b.name }) : b.name}</option>)}
      </SelectField>
      {value ? (
        <div className="u-mb-3" data-testid="brand-inherited" role="group" aria-label={t('inheritedGroup')}>
          {rules.unknownParent ? <p className="muted u-m-0">{t('inheritedUnknown')}</p> : (
            <>
              <InheritedList title={t('inheritedBanned')} rows={rules.banned} empty={t('inheritedBannedNone')} />
              <InheritedList title={t('inheritedAvoid')} rows={rules.avoid} empty={t('inheritedAvoidNone')} />
              <p className="muted u-fs-13 u-m-0">{t('inheritedNot')}</p>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function InheritedList({ title, rows, empty }: { title: string; rows: InheritedPhrase[]; empty: string }): JSX.Element {
  const { t } = useTranslation('brand');
  return (
    <div className="u-mb-2">
      <p className="u-fw-600 u-fs-13 u-m-0">{title}</p>
      {rows.length === 0 ? <p className="muted u-fs-13 u-m-0">{empty}</p> : (
        <ul className="u-m-0 u-fs-13">
          {rows.map((r) => <li key={r.phrase}>{t('inheritedRow', { phrase: r.phrase, brand: r.from })}</li>)}
        </ul>
      )}
    </div>
  );
}
