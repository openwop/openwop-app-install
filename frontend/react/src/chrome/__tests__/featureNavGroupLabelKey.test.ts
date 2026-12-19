/**
 * ADR 1236 N1 — a group a feature introduces (`FrontendFeature.navGroups`) can
 * carry a `labelKey`, so an adopter's group header (CasaVoga's Pipeline, Design,
 * Firm) translates instead of rendering its English literal in every locale.
 *
 * The key resolves the way a feature's nav entries do: in the `nav` namespace,
 * inside the feature's own `<id>.` prefix, with the literal `label` as the
 * English fallback. Every group-title surface (Sidebar, AdminLayout, ⌘K, admin
 * overview, menu settings) resolves `tn(GROUP_LABEL_KEYS[id] ?? '', { defaultValue: label })`,
 * so the key reaches all of them through `GROUP_LABEL_KEYS`.
 *
 * Red under: dropping the feature keys from `GROUP_LABEL_KEYS`, accepting a key
 * outside the feature's prefix (it could retarget a host group's header), or
 * letting a feature key override a host one.
 */
import { describe, it, expect } from 'vitest';
import i18n from '../../i18n/index.js';
import { GROUP_LABEL_KEYS, withFeatureGroupLabelKeys } from '../features.js';
import { featureNavGroupLabelKeys, FRONTEND_FEATURES } from '../../features/registry.js';
import { loadFeatureExtensions } from '../../features/featureExtensions.js';

/** The title a group-header surface renders for `label` in `locale`. */
function groupTitle(keys: Record<string, string>, label: string, locale: string): string {
  return i18n.getFixedT(locale, 'nav')(keys[label] ?? '', { defaultValue: label });
}

describe('feature nav group labelKey (ADR 1236 N1)', () => {
  it('keeps a key inside the feature prefix and ignores one outside it', () => {
    expect(featureNavGroupLabelKeys([
      { id: 'demo', navGroups: [
        { label: 'Pipeline', labelKey: 'demo.groupPipeline', after: 'Workspace' },
        { label: 'Firm', after: 'Workspace' },
        { label: 'Design', labelKey: 'groupCrm', after: 'Workspace' },
        { label: 'Other', labelKey: 'demox.groupOther', after: 'Workspace' },
      ] },
    ])).toEqual({ Pipeline: 'demo.groupPipeline' });
  });

  it('translates a keyed group header and falls back to the literal without a key', () => {
    i18n.addResourceBundle('fr', 'nav', { 'demo.groupPipeline': 'Flux de travail' }, true, false);
    const keys = featureNavGroupLabelKeys([
      { id: 'demo', navGroups: [{ label: 'Pipeline', labelKey: 'demo.groupPipeline', after: 'Workspace' }, { label: 'Firm', after: 'Workspace' }] },
    ]);
    expect(groupTitle(keys, 'Pipeline', 'fr')).toBe('Flux de travail');
    // English has no catalog entry for the feature key: the literal is the fallback.
    expect(groupTitle(keys, 'Pipeline', 'en')).toBe('Pipeline');
    expect(groupTitle(keys, 'Firm', 'fr')).toBe('Firm');
  });

  it('merges feature keys into the group-key table, and a host key always wins', () => {
    expect(withFeatureGroupLabelKeys({ CRM: 'groupCrm' }, { Pipeline: 'demo.groupPipeline', CRM: 'demo.crm' }))
      .toEqual({ CRM: 'groupCrm', Pipeline: 'demo.groupPipeline' });
  });

  it('the shipped GROUP_LABEL_KEYS carries every shipped feature key, and a host key is never overridden', () => {
    const featureKeys = featureNavGroupLabelKeys();
    for (const [label, key] of Object.entries(featureKeys)) expect(GROUP_LABEL_KEYS[label]).toBe(key);
    // Host groups keep their own keys (the merge puts host keys last).
    expect(GROUP_LABEL_KEYS.Workspace).toBe('groupWorkspace');
    expect(GROUP_LABEL_KEYS.CRM).toBe('groupCrm');
  });

  it('every shipped group labelKey is prefixed and has a translation in that feature\'s nav catalog', async () => {
    const lazy = new Map((await loadFeatureExtensions()).map(({ feature, ext }) => [feature.id, ext.navMessages ?? {}]));
    const problems: string[] = [];
    for (const f of FRONTEND_FEATURES) {
      for (const g of f.navGroups ?? []) {
        if (g.labelKey === undefined) continue;
        if (!g.labelKey.startsWith(`${f.id}.`)) { problems.push(`${f.id} ${g.label}: ${g.labelKey} is outside the feature prefix`); continue; }
        const catalogs = [f.navMessages ?? {}, lazy.get(f.id) ?? {}];
        const known = catalogs.some((c) => Object.values(c).some((m) => g.labelKey! in m));
        if (!known) problems.push(`${f.id} ${g.label}: ${g.labelKey} has no navMessages entry`);
      }
    }
    expect(problems).toEqual([]);
  });
});
