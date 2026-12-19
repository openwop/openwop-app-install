/**
 * Entities product helpers (ADR 0386). The key grammar and namespace resolution
 * moved to the host content kernel (`host/contentKernel/namespace.ts`, core-shrink
 * W2c); the locale context stays here, with the toggle it reads.
 */
import { resolveOne } from '../../host/featureToggles/service.js';
import { listOrgs } from '../../host/accessControlService.js';
import { getContentLanguageSettings } from '../../host/contentLocales.js';

/**
 * ADR 0406 — the ONE locale-context resolver for entity localization
 * (surface + tools + routes): undefined when the `entities-localization`
 * toggle is off, the tenant has no org, or no locales are authored — callers
 * then serve base values, byte-identical to pre-localization. Settings anchor
 * = the tenant's PRIMARY org (entities are tenant-scoped; recorded ADR open
 * question for multi-org tenants).
 */
export async function entityLocaleContext(
  tenantId: string,
): Promise<{ baseLocale: string; supportedLocales: string[] } | undefined> {
  if (!(await resolveOne('entities-localization', { tenantId }))?.enabled) return undefined;
  const orgId = (await listOrgs(tenantId))[0]?.orgId;
  if (!orgId) return undefined;
  const settings = await getContentLanguageSettings(tenantId, orgId);
  if (settings.supportedLocales.length === 0) return undefined;
  return { baseLocale: settings.baseLocale, supportedLocales: settings.supportedLocales };
}
