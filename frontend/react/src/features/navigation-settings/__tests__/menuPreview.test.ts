/**
 * Menu Settings live preview (ADR 0139) renders through the production resolver.
 * A personal (`user`) preview layers the draft over the tenant default; a
 * workspace-default (`tenant`) preview is what EVERYONE will inherit, so it must
 * not include the editing operator's own personal overlay. Each case is the
 * other's positive control (`/operations` is feature-gated, so `hidden` applies).
 */
import { describe, expect, it } from 'vitest';
import { EMPTY_ADOPTER_MENU, EMPTY_MENU_CONFIG } from '../../../chrome/navConfig/types.js';
import { resolveMenuPreview } from '../menuPreview.js';

const authority = { admin: true, superadmin: true, scopes: [] };

describe('Menu Settings live preview parity', () => {
  it('user preview merges the tenant default beneath the draft', () => {
    const preview = resolveMenuPreview('user', EMPTY_MENU_CONFIG, {
      tenant: { headers: [], items: { '/operations': { hidden: true } } },
      user: EMPTY_MENU_CONFIG,
    }, () => true, authority, EMPTY_ADOPTER_MENU);
    expect(preview.admin.flatMap((group) => group.items).some((item) => item.to === '/operations')).toBe(false);
  });

  it('workspace-default preview excludes the current operator personal overlay', () => {
    const preview = resolveMenuPreview('tenant', EMPTY_MENU_CONFIG, {
      tenant: EMPTY_MENU_CONFIG,
      user: { headers: [], items: { '/operations': { hidden: true } } },
    }, () => true, authority, EMPTY_ADOPTER_MENU);
    expect(preview.admin.flatMap((group) => group.items).some((item) => item.to === '/operations')).toBe(true);
  });

  // ADR 1106 D2 — red if the preview drops the adopter layer: the editor would
  // preview a menu the rails do not render.
  it('both previews sit on the adopter layer', () => {
    const adopter = { items: { '/operations': { hidden: true } }, headers: [] };
    const bundle = { tenant: EMPTY_MENU_CONFIG, user: EMPTY_MENU_CONFIG };
    for (const scope of ['user', 'tenant'] as const) {
      const preview = resolveMenuPreview(scope, EMPTY_MENU_CONFIG, bundle, () => true, authority, adopter);
      expect(preview.admin.flatMap((group) => group.items).some((item) => item.to === '/operations')).toBe(false);
    }
  });
});
