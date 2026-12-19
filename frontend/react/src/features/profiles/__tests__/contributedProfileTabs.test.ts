/**
 * Core-shrink Wave 2 (ADR 1241, S8) — the My Profile `profileTabs` slot. Pins the
 * HOST's contract with stub tabs, not any feature's tab:
 *  - a contributed tab is listed while its feature is on and not plan-locked;
 *  - a toggle that resolved OFF, or a plan lock, removes it; another feature keeps its tab;
 *  - an UNKNOWN toggle state (still loading, or the read failed) keeps it listed,
 *    with a loading / failed panel instead of the feature's content (TWIN-UX-1);
 *  - a key that collides with a host tab or an earlier contribution is dropped;
 *  - the registry reader tags each declared tab with its owner, in registry order;
 *  - the page reads the slot and never imports a feature's tab directly.
 *
 * Sabotage-witnessed: list tabs without the `enabled` check → the "off" case reds;
 * drop the `locked` check → the "locked" case reds; drop the loading/failed carve-out
 * → the "unknown" case reds; drop `profileTabs` from the reader → the loader case reds.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contributedPanelState, listedProfileTabs, type ContributedProfileTab, type ProfileTabAccess } from '../contributedProfileTabs.js';

const TABS: ContributedProfileTab[] = [
  { featureId: 'stub-a', key: 'alpha', label: 'Alpha', render: () => null },
  { featureId: 'stub-b', key: 'beta', label: 'Beta', render: () => null },
];
const HOST = ['profile', 'board', 'twin'];
const access = (o: Partial<{ off: string[]; locked: string[]; loading: boolean; failed: boolean; resolved: boolean }> = {}): ProfileTabAccess => ({
  enabled: (id) => (o.resolved ?? true) && !(o.off ?? []).includes(id),
  locked: (id) => (o.locked ?? []).includes(id),
  loading: o.loading ?? false,
  resolutionFailed: o.failed ?? false,
});
const keys = (tabs: ContributedProfileTab[]) => tabs.map((t) => t.key);

describe('My Profile feature tabs (profileTabs slot)', () => {
  it('lists every tab whose feature is on and entitled, in registry order', () => {
    expect(keys(listedProfileTabs(TABS, HOST, access()))).toEqual(['alpha', 'beta']);
    expect(contributedPanelState(TABS[0]!, access())).toBe('ready');
  });

  it('drops a tab whose toggle resolved off; another feature keeps its tab', () => {
    expect(keys(listedProfileTabs(TABS, HOST, access({ off: ['stub-a'] })))).toEqual(['beta']);
  });

  it('drops a tab whose feature is plan-locked (on, not entitled)', () => {
    expect(keys(listedProfileTabs(TABS, HOST, access({ locked: ['stub-b'] })))).toEqual(['alpha']);
  });

  it('keeps a tab listed while the toggle read is unknown, and says which unknown it is', () => {
    const loading = access({ resolved: false, loading: true });
    expect(keys(listedProfileTabs(TABS, HOST, loading))).toEqual(['alpha', 'beta']);
    expect(contributedPanelState(TABS[0]!, loading)).toBe('loading');
    const failed = access({ resolved: false, failed: true });
    expect(keys(listedProfileTabs(TABS, HOST, failed))).toEqual(['alpha', 'beta']);
    expect(contributedPanelState(TABS[0]!, failed)).toBe('failed');
  });

  it('a key that collides with a host tab or an earlier contribution is dropped', () => {
    const clash: ContributedProfileTab[] = [
      { featureId: 'stub-a', key: 'twin', label: 'Twin?', render: () => null },
      ...TABS,
      { featureId: 'stub-c', key: 'alpha', label: 'Alpha again', render: () => null },
    ];
    expect(listedProfileTabs(clash, HOST, access()).map((t) => `${t.featureId}:${t.key}`)).toEqual(['stub-a:alpha', 'stub-b:beta']);
  });

  it('the registry reader tags each declared tab with its owning feature, in registry order', async () => {
    const { featureProfileTabs, loadFeatureExtensions } = await import('../../featureExtensions.js');
    const loaded = await loadFeatureExtensions([
      { id: 'f1', routes: [], lazyExtensions: async () => ({ profileTabs: [{ key: 'x', label: 'X', render: () => null }] }) },
      { id: 'f2', routes: [] },
      { id: 'f3', routes: [], lazyExtensions: async () => ({ profileTabs: [{ key: 'y', label: 'Y', render: () => null }] }) },
    ]);
    expect(featureProfileTabs(loaded).map((t) => `${t.featureId}:${t.key}`)).toEqual(['f1:x', 'f3:y']);
  });

  it('the profile page reads the slot', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'ProfilePage.tsx'), 'utf8');
    expect(src).toMatch(/featureProfileTabs\(\)/);
    expect(src).toMatch(/listedProfileTabs\(/);
  });
});
