/**
 * ADR 1278 (PLT-01) — the client setup "brand" check, owned here. The client's brand
 * is its first active brand (the `campaign-ops/clientContext` convention). Done when
 * it says who the client is (a voice) and what it offers (a tagline or a pitch); the
 * generators read both. Stored state only: there is nothing outside to ask.
 */
import { registerClientSetupCheck } from '../../host/clientSetup.js';
import { listBrands } from './brandService.js';

export function registerBrandClientSetupCheck(): void {
  registerClientSetupCheck('brand', {
    featureId: 'brand',
    fixPath: '/brand',
    run: async ({ tenantId, orgId }) => {
      const brand = (await listBrands(tenantId, orgId)).find((b) => b.status === 'active');
      if (!brand) return { status: 'missing', codes: ['no_brand'] };
      const codes: string[] = [];
      if (!brand.voiceProfile?.voice?.trim()) codes.push('no_voice');
      if (!brand.positioning?.tagline?.trim() && !brand.positioning?.elevatorPitch?.trim()) codes.push('no_positioning');
      return codes.length ? { status: 'warn', codes, facts: { brand: brand.name } } : { status: 'ok', facts: { brand: brand.name } };
    },
  });
}
