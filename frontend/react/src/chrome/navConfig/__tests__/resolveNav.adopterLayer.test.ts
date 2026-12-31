/**
 * ADR 1106 D2 / ADR 1236 PR 1 — the adopter menu layer in the resolver.
 *
 * The merge order is stock < adopter < tenant (workspace) < user (personal), per
 * field. The adopter layer can move, reorder, hide and pin entries, rename and
 * reorder headers, give a header a catalog key, and rename entries. Only the
 * adopter layer may rename: a stored layer carrying `label`/`labelKey`/`hint`
 * or a header `labelKey` (it never should; the server strips them) is ignored.
 * Clearing a stored layer (Menu settings "Reset") lands on the adopter layer,
 * not on the stock menu. And openwop-app ships NO adopter file, so the loaded
 * layer is empty and the resolved menu equals the stock one.
 *
 * Sabotage, each red (the first was RUN by hand, 2026-12-08: 7 of this file's 14
 * cases and 3 of menuAdopterLayer.test.tsx's 4 went red):
 * - drop the adopter layer from `effectiveMenuConfig` (`mergeLayers(...stored)`)
 *   → the precedence, hide, pin, header-order and reset cases;
 * - merge it ABOVE the stored layers → the precedence case;
 * - read entry words from the merged layers (`merged.items[f.path]`) instead of
 *   `adopter.items[f.path]`, or header keys from merged headers → "a stored layer cannot rename";
 * - drop `adopterNav` from `resolveNav` → the rename cases;
 * - make `adopterNav` keep the declared `labelKey` → "a literal rename replaces the host key";
 * - drop the `labelKey` branch in `applyHeaderOverrides` or in `navGroupTitle` → the header-key case;
 * - key `adopterHeaderKeys` by id alone (ignore `tier`) → "a header key applies only in its tier";
 * - apply the adopter layer BEFORE the access, toggle and authority gates → "cannot widen".
 */
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { FEATURES, navItemIsActive } from '../../features.js';
import type { FeatureRoute, FeatureTier, IconCmp } from '../../featureTypes.js';
import { navGroupTitle, navLabel, navHint } from '../../navText.js';
import { ADOPTER_MENU_LAYER } from '../adopterMenu.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveNav, type ResolvedNav } from '../resolveNav.js';
import { EMPTY_ADOPTER_MENU, EMPTY_MENU_CONFIG, type AdopterMenuConfig, type MenuConfig } from '../types.js';

const allow = (): boolean => true;
const icon: IconCmp = () => null;

function feat(path: string, tier: FeatureTier, group: string, opts: { order?: number; labelKey?: string; lockVisible?: boolean; featureId?: string; superadminOnly?: boolean; requiredScope?: string } = {}): FeatureRoute {
  return {
    path,
    element: createElement('div'),
    tier,
    archetype: tier === 'admin' ? 'admin' : 'standard-index',
    nav: {
      group, icon,
      ...(opts.labelKey ? { labelKey: opts.labelKey, hintKey: `${opts.labelKey}Hint` } : { label: path, hint: '' }),
      ...(opts.order !== undefined ? { order: opts.order } : {}),
      ...(opts.lockVisible ? { lockVisible: true } : {}),
      ...(opts.featureId ? { featureId: opts.featureId } : {}),
      ...(opts.superadminOnly ? { superadminOnly: true } : {}),
      ...(opts.requiredScope ? { requiredScope: opts.requiredScope } : {}),
    },
  };
}

const layout = (r: ResolvedNav, tier: 'workspace' | 'admin' = 'workspace'): [string, string[]][] =>
  r[tier].map((g) => [g.id, g.items.map((i) => i.to)]);

const features = [
  feat('/a', 'workspace', 'Workspace', { order: 1 }),
  feat('/b', 'workspace', 'Workspace', { order: 2 }),
  feat('/c', 'workspace', 'CRM', { order: 1 }),
];

describe('adopter layer — merge order stock < adopter < tenant < user', () => {
  const adopter: AdopterMenuConfig = { items: { '/a': { group: 'CRM', order: 9 } }, headers: [] };
  const tenant: MenuConfig = { items: { '/a': { group: 'Sales' } }, headers: [] };
  const user: MenuConfig = { items: { '/a': { group: 'Commerce' } }, headers: [] };

  it('each layer beats the one beneath it, per field', () => {
    const groupOfA = (r: ResolvedNav): string | undefined => r.workspace.find((g) => g.items.some((i) => i.to === '/a'))?.id;
    expect(groupOfA(resolveNav({ features, access: allow }))).toBe('Workspace');
    expect(groupOfA(resolveNav({ features, adopter, access: allow }))).toBe('CRM');
    expect(groupOfA(resolveNav({ features, adopter, tenant, access: allow }))).toBe('Sales');
    expect(groupOfA(resolveNav({ features, adopter, tenant, user, access: allow }))).toBe('Commerce');
  });

  it('a field a higher layer leaves unset falls through to the adopter value', () => {
    // The tenant moves /a back to Workspace but says nothing about order: the
    // adopter's order 9 still puts it after /b.
    const r = resolveNav({ features, adopter, tenant: { items: { '/a': { group: 'Workspace' } }, headers: [] }, access: allow });
    expect(layout(r)).toEqual([['Workspace', ['/b', '/a']], ['CRM', ['/c']]]);
  });
});

describe('adopter layer — hide, pin, order', () => {
  it('hides an entry; a workspace or personal layer can show it again with hidden:false', () => {
    const adopter: AdopterMenuConfig = { items: { '/b': { hidden: true } }, headers: [] };
    expect(layout(resolveNav({ features, adopter, access: allow }))).toEqual([['Workspace', ['/a']], ['CRM', ['/c']]]);
    const shown = resolveNav({ features, adopter, user: { items: { '/b': { hidden: false } }, headers: [] }, access: allow });
    expect(layout(shown)).toEqual([['Workspace', ['/a', '/b']], ['CRM', ['/c']]]);
  });

  it('cannot hide a lockVisible entry (ADR 1106 D1 lock set)', () => {
    const locked = [feat('/settings', 'workspace', 'Workspace', { lockVisible: true })];
    const adopter: AdopterMenuConfig = { items: { '/settings': { hidden: true } }, headers: [] };
    expect(layout(resolveNav({ features: locked, adopter, access: allow }))).toEqual([['Workspace', ['/settings']]]);
  });

  it('pins an entry into the header-less Pinned group, at its order', () => {
    const adopter: AdopterMenuConfig = { items: { '/c': { group: 'Pinned', order: 1 } }, headers: [] };
    const r = resolveNav({ features, adopter, access: allow });
    expect(r.workspace[0]).toMatchObject({ id: 'Pinned', headerless: true });
    expect(layout(r)).toEqual([['Pinned', ['/c']], ['Workspace', ['/a', '/b']]]);
  });

  it('reorders groups with header order; a stored layer can reorder them back', () => {
    const adopter: AdopterMenuConfig = { items: {}, headers: [{ id: 'CRM', tier: 'workspace', order: -1 }] };
    expect(resolveNav({ features, adopter, access: allow }).workspace.map((g) => g.id)).toEqual(['CRM', 'Workspace']);
    const tenant: MenuConfig = { items: {}, headers: [{ id: 'CRM', tier: 'workspace', order: 99 }] };
    expect(resolveNav({ features, adopter, tenant, access: allow }).workspace.map((g) => g.id)).toEqual(['Workspace', 'CRM']);
  });

  it('adds a header of its own and places entries under it', () => {
    const adopter: AdopterMenuConfig = {
      items: { '/a': { group: 'Pipeline' }, '/c': { group: 'Pipeline' } },
      headers: [{ id: 'Pipeline', tier: 'workspace', order: -1 }],
    };
    expect(layout(resolveNav({ features, adopter, access: allow }))).toEqual([['Pipeline', ['/a', '/c']], ['Workspace', ['/b']]]);
  });
});

describe('adopter layer — it cannot widen access', () => {
  it('hidden:false and a group move never reveal a toggled-off, superadmin-only or scoped entry', () => {
    const gated = [
      feat('/open', 'admin', 'Operations'),
      feat('/off', 'admin', 'Operations', { featureId: 'flagOff' }),
      feat('/root', 'admin', 'Operations', { superadminOnly: true }),
      feat('/scoped', 'admin', 'Operations', { requiredScope: 'runs:read' }),
    ];
    const adopter: AdopterMenuConfig = {
      items: Object.fromEntries(['/off', '/root', '/scoped'].map((p) => [p, { hidden: false, group: 'Platform', order: 0 }])),
      headers: [],
    };
    const r = resolveNav({
      features: gated, adopter, access: (id) => id !== 'flagOff',
      authority: { admin: true, superadmin: false, scopes: [] },
    });
    expect(layout(r, 'admin')).toEqual([['Operations', ['/open']]]);
  });
});

describe('adopter layer — renames (adopter only)', () => {
  const keyed = [feat('/k', 'workspace', 'Workspace', { labelKey: 'chatLabel' })];
  const itemOf = (r: ResolvedNav) => r.workspace[0]!.items[0]!;

  it('a literal rename replaces the host key (which would otherwise win)', () => {
    const adopter: AdopterMenuConfig = { items: { '/k': { label: 'Studio chat', hint: 'Talk to Voga' } }, headers: [] };
    const item = itemOf(resolveNav({ features: keyed, adopter, access: allow }));
    expect(item.labelKey).toBeUndefined();
    expect(item.hintKey).toBeUndefined();
    expect(navLabel(item)).toBe('Studio chat');
    expect(navHint(item)).toBe('Talk to Voga');
  });

  it('a key rename resolves in the nav namespace, its literal as the English fallback', () => {
    const adopter: AdopterMenuConfig = { items: { '/k': { labelKey: 'agentsLabel' } }, headers: [] };
    const item = itemOf(resolveNav({ features: keyed, adopter, access: allow }));
    expect(navLabel(item)).toBe(navLabel({ labelKey: 'agentsLabel' }));
    expect(navLabel(item)).not.toBe(navLabel({ labelKey: 'chatLabel' }));
    const missing = itemOf(resolveNav({ features: keyed, adopter: { items: { '/k': { labelKey: 'adopter-x.none', label: 'Fallback' } }, headers: [] }, access: allow }));
    expect(navLabel(missing)).toBe('Fallback');
    // The hint was not renamed, so the declared hint key stays.
    expect(missing.hintKey).toBe('chatLabelHint');
  });

  it('a stored layer cannot rename an entry or key a header, whatever its row holds', () => {
    // A row the server would never write: built from JSON, as it arrives over the wire.
    const stored: MenuConfig = JSON.parse(
      '{"items":{"/k":{"label":"Hijack","labelKey":"agentsLabel","hint":"x"}},"headers":[{"id":"Workspace","tier":"workspace","labelKey":"groupCrm"}]}',
    );
    for (const r of [
      resolveNav({ features: keyed, tenant: stored, access: allow }),
      resolveNav({ features: keyed, user: stored, access: allow }),
    ]) {
      const item = itemOf(r);
      expect(item.labelKey).toBe('chatLabel');
      expect(item.label).toBeUndefined();
      expect(r.workspace[0]!.labelKey).toBeUndefined();
      expect(navGroupTitle(r.workspace[0]!)).toBe('Workspace');
    }
  });

  it('a header labelKey titles the group; a literal label from any layer wins over it', () => {
    const adopter: AdopterMenuConfig = { items: {}, headers: [{ id: 'Workspace', tier: 'workspace', labelKey: 'groupCrm' }] };
    const keyedGroup = resolveNav({ features, adopter, access: allow }).workspace.find((g) => g.id === 'Workspace')!;
    expect(keyedGroup.labelKey).toBe('groupCrm');
    expect(navGroupTitle(keyedGroup)).toBe('CRM');
    const tenant: MenuConfig = { items: {}, headers: [{ id: 'Workspace', tier: 'workspace', label: 'Our work' }] };
    const renamed = resolveNav({ features, adopter, tenant, access: allow }).workspace.find((g) => g.id === 'Workspace')!;
    expect(navGroupTitle(renamed)).toBe('Our work');
  });
});

describe('adopter layer — header keys are per tier', () => {
  it('a header key applies only in its tier', () => {
    const both = [feat('/w', 'workspace', 'Workspace'), feat('/a', 'admin', 'Workspace')];
    const adopter: AdopterMenuConfig = { items: {}, headers: [{ id: 'Workspace', tier: 'admin', labelKey: 'groupCrm' }] };
    const r = resolveNav({ features: both, adopter, access: allow });
    expect(r.admin[0]!.labelKey).toBe('groupCrm');
    expect(r.workspace[0]!.labelKey).toBeUndefined();
  });
});

describe('adopter layer — reset lands on the adopter menu, not the stock one', () => {
  it('clearing the stored layers resolves exactly the adopter-only menu', () => {
    const adopter: AdopterMenuConfig = { items: { '/a': { group: 'CRM' }, '/b': { hidden: true } }, headers: [] };
    const edited = resolveNav({ features, adopter, tenant: { items: { '/b': { hidden: false } }, headers: [] }, user: { items: { '/a': { group: 'Workspace' } }, headers: [] }, access: allow });
    expect(layout(edited)).toEqual([['Workspace', ['/a', '/b']], ['CRM', ['/c']]]);
    const reset = resolveNav({ features, adopter, tenant: EMPTY_MENU_CONFIG, user: EMPTY_MENU_CONFIG, access: allow });
    expect(layout(reset)).toEqual([['CRM', ['/a', '/c']]]);
    expect(layout(reset)).not.toEqual(layout(resolveNav({ features, access: allow })));
  });
});

describe('adopter layer — the stock install has none', () => {
  it('openwop-app ships no src/adopter/menu.ts, so the loaded layer is empty', () => {
    expect(ADOPTER_MENU_LAYER).toEqual(EMPTY_ADOPTER_MENU);
  });

  it('the loaded (empty) layer changes nothing in the full stock menu, for every authority', () => {
    for (const authority of [undefined, { admin: true, superadmin: true, scopes: [] }, { admin: false, superadmin: false, scopes: [] }]) {
      const base = { features: FEATURES, access: allow, ...(authority ? { authority } : {}) };
      expect(resolveNav({ ...base, adopter: ADOPTER_MENU_LAYER })).toEqual(resolveNav(base));
    }
  });
});

describe('issue 7256 — the adopter says which pages light an entry', () => {
  const declared = features.map((f) => (f.path === '/a' ? { ...f, nav: { ...f.nav!, activeFor: ['/a-old'], notUnder: ['/a/new'] } } : f));
  const itemA = (input: { adopter?: AdopterMenuConfig; tenant?: MenuConfig }) =>
    resolveNav({ features: declared, access: allow, ...input }).workspace.flatMap((g) => g.items).find((i) => i.to === '/a')!;
  const lit = (item: ReturnType<typeof itemA>) => ['/a', '/a-old', '/a/new', '/setup', '/setup/rooms', '/setup/old', '/setupx'].filter((p) => navItemIsActive(item, p));

  it('adds to the feature\'s own lists, and notUnder wins', () => {
    expect(lit(itemA({}))).toEqual(['/a', '/a-old']);
    const adopter: AdopterMenuConfig = { items: { '/a': { activeFor: ['/setup'], notUnder: ['/setup/old'] } }, headers: [] };
    expect(lit(itemA({ adopter }))).toEqual(['/a', '/a-old', '/setup', '/setup/rooms']);
    expect(itemA({ adopter }).label).toBe('/a'); // the words are untouched
  });

  it('a stored layer cannot set them', () => {
    const tenant = { items: { '/a': { activeFor: ['/setup'] } }, headers: [] } as MenuConfig;
    expect(lit(itemA({ tenant }))).toEqual(['/a', '/a-old']);
  });
});

// ADR 1236 O2/O3. Red when: `adopterNarrowed` is not applied in `resolveNav`, reads the merged
// layers instead of the adopter's, or replaces the declared nav's restriction.
describe('adopter superadminOnly', () => {
  const admin = [
    feat('/models', 'admin', 'Operations', { order: 1 }),
    feat('/menu', 'admin', 'Operations', { order: 2, lockVisible: true }),
    feat('/root', 'admin', 'Operations', { order: 3, superadminOnly: true }),
    feat('/right', 'admin', 'Operations', { order: 4 }),
  ];
  const adopter: AdopterMenuConfig = { items: { '/models': { superadminOnly: true }, '/menu': { superadminOnly: true }, '/root': { order: 3 } }, headers: [] };
  const paths = (superadmin: boolean, stored: MenuConfig = EMPTY_MENU_CONFIG): string[] =>
    resolveNav({ features: admin, adopter, tenant: stored, user: stored, access: allow, authority: { admin: true, superadmin, scopes: [] } })
      .admin.flatMap((g) => g.items.map((i) => i.to));

  it('hides the entry from a workspace admin, a locked one included, and shows it to a superadmin', () => {
    expect(paths(false)).toEqual(['/right']);
    expect(paths(true)).toEqual(['/models', '/menu', '/root', '/right']);
  });

  it('no stored layer can lift it or set it', () => {
    // A row the server would never store: the resolver must not read the field from it either.
    const stored = { items: { '/models': { hidden: false, superadminOnly: false }, '/right': { superadminOnly: true } }, headers: [] } as unknown as MenuConfig;
    expect(paths(false, stored)).toEqual(['/right']);
  });
});

/** Class H (ADR 1236 O2): each host-global console → the route file whose `requireSuperadmin`
 *  it projects, and the backend test that signs in without that right and is refused. */
const CLASS_H: Record<string, [routes: string, witness: string]> = {
  '/feature-toggles': ['src/routes/featureToggles.ts', 'test/feature-toggles-superadmin.test.ts'],
  '/agent-allowlists': ['src/routes/agentAllowlists.ts', 'test/agent-allowlists-routes.test.ts'],
  '/audit-log': ['src/routes/governance.ts', 'test/governance.test.ts'],
  '/data-health': ['src/features/data-health/routes.ts', 'test/adr1167-data-health.test.ts'],
  '/data-catalog': ['src/features/data-health/routes.ts', 'test/adr1169-data-catalog-route.test.ts'],
  '/data-retention': ['src/features/data-health/routes.ts', 'test/adr1167-data-health.test.ts'],
  '/heartbeat-settings': ['src/features/heartbeat-admin/routes.ts', 'test/heartbeat-admin-routes.test.ts'],
  '/free-tier-settings': ['src/features/managed-tier-admin/routes.ts', 'test/managed-tier-admin-routes.test.ts'],
  '/operations': ['src/features/operations/routes.ts', 'test/operations-dispatch-outbox.test.ts'],
  '/runtime-posture': ['src/features/runtime-posture/routes.ts', 'test/adr0742-runtime-posture.test.ts'],
};

// Red when an entry gains or loses `superadminOnly` without a row here, or its route file drops the gate.
it('every superadmin-only entry matches a route the server keeps to superadmins', () => {
  const backend = join(process.cwd(), '..', '..', 'backend', 'typescript');
  expect(FEATURES.filter((f) => f.nav?.superadminOnly).map((f) => f.path).sort()).toEqual(Object.keys(CLASS_H).sort());
  for (const [path, [routes, witness]] of Object.entries(CLASS_H)) {
    expect(readFileSync(join(backend, routes), 'utf8'), path).toMatch(/requireSuperadmin\(req/);
    expect(readFileSync(join(backend, witness), 'utf8'), path).toContain('toBe(403)');
  }
});

it('the consoles an adopter would group together have distinct icons (ADR 1236 N3)', () => {
  const icons = ['/operations', '/heartbeat-settings', '/runtime-posture'].map((p) => FEATURES.find((f) => f.path === p)?.nav?.icon);
  expect(icons).not.toContain(undefined);
  expect(new Set(icons).size).toBe(3);
});
