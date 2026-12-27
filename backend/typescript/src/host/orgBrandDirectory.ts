/**
 * ADR 1285 (Campaign Studio KNO-13) — the org's brands, for a feature that must name or
 * check them without importing the brand feature (a distribution may leave brand out:
 * ADR 1106's import-closure rule).
 *
 * The brand feature registers the lister at boot. With no lister (brand not in this
 * distribution, or a test that did not boot it) an org has no brands: a brand id is then
 * refused as unknown, and grounding is never narrowed by a brand that cannot exist.
 */
export interface OrgBrandRef { brandId: string; name: string; archived: boolean }
type OrgBrandLister = (tenantId: string, orgId: string) => Promise<OrgBrandRef[]>;

let lister: OrgBrandLister | null = null;

export function registerOrgBrandDirectory(fn: OrgBrandLister): void { lister = fn; }

export async function listOrgBrandRefs(tenantId: string, orgId: string): Promise<OrgBrandRef[]> {
  return lister ? lister(tenantId, orgId) : [];
}
