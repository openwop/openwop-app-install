/**
 * Campaign Studio CMP-09 (part) — a new brief starts with the client's usual
 * brand and personas already chosen, so nobody picks them again each time.
 *
 * "Usual" is what the client's most recently edited brief used. A client with no
 * brief yet, and exactly one brand, starts with that brand. Every suggestion is
 * checked against what exists now: a brand or persona that was deleted, or that
 * belongs to another client, is never suggested. Each one is a ticked box the
 * person can untick before creating; nothing is applied silently.
 *
 * `usualBriefSetup` is pure and exported for its tests. When the brand list has
 * not loaded (or failed), no brand is suggested: an id that cannot be checked is
 * not offered.
 */
import { useTranslation } from 'react-i18next';
import { CheckboxField } from '../../ui/Field.js';
import type { BrandRef, CampaignBrief, Persona } from './campaignBriefClient.js';

export interface UsualSetup {
  brand?: { id: string; name: string };
  personas: Array<{ id: string; name: string }>;
  /** Where the suggestion comes from: the latest brief, or the client's only brand. */
  source: { kind: 'brief'; name: string } | { kind: 'only-brand' } | null;
}

export function usualBriefSetup(orgId: string, briefs: readonly CampaignBrief[], brands: readonly BrandRef[] | null, personas: readonly Persona[]): UsualSetup {
  const own = (brands ?? []).filter((b) => b.orgId === orgId);
  const latest = briefs.filter((b) => b.orgId === orgId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))[0];
  if (!latest) {
    const only = own.length === 1 ? own[0] : undefined;
    return only ? { brand: { id: only.id, name: only.name }, personas: [], source: { kind: 'only-brand' } } : { personas: [], source: null };
  }
  const brand = latest.brandId ? own.find((b) => b.id === latest.brandId) : undefined;
  const people = latest.personaIds
    .map((id) => personas.find((p) => p.id === id && p.orgId === orgId))
    .filter((p): p is Persona => p !== undefined)
    .map((p) => ({ id: p.id, name: p.name }));
  if (!brand && people.length === 0) return { personas: [], source: null };
  return { ...(brand ? { brand: { id: brand.id, name: brand.name } } : {}), personas: people, source: { kind: 'brief', name: latest.name } };
}

/** What a create call should carry, given the suggestions and the ones unticked. */
export function chosenSetup(setup: UsualSetup, off: ReadonlySet<string>): { brandId?: string; personaIds?: string[] } {
  const personaIds = setup.personas.filter((p) => !off.has(p.id)).map((p) => p.id);
  return {
    ...(setup.brand && !off.has(setup.brand.id) ? { brandId: setup.brand.id } : {}),
    ...(personaIds.length > 0 ? { personaIds } : {}),
  };
}

export function UsualSetupFields({ setup, off, onToggle }: { setup: UsualSetup; off: ReadonlySet<string>; onToggle: (id: string) => void }): JSX.Element | null {
  const { t } = useTranslation('campaign-brief');
  if (!setup.source) return null;
  const brand = setup.brand;
  return (
    <fieldset className="field" data-testid="brief-usual-setup">
      <legend className="field-label">{t('usualSetupLegend')}</legend>
      <p className="u-label-sm muted u-m-0">
        {setup.source.kind === 'brief' ? t('usualSetupFromBrief', { name: setup.source.name }) : t('usualSetupOnlyBrand')}
      </p>
      {brand ? (
        <CheckboxField label={t('usualSetupBrand', { name: brand.name })} checked={!off.has(brand.id)} onChange={() => onToggle(brand.id)} />
      ) : null}
      {setup.personas.map((p) => (
        <CheckboxField key={p.id} label={t('usualSetupPersona', { name: p.name })} checked={!off.has(p.id)} onChange={() => onToggle(p.id)} />
      ))}
    </fieldset>
  );
}
