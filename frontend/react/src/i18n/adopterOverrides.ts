/**
 * ADR 1107 D3 — adopter wording for the shell's own namespaces.
 *
 * An adopter repo (a white-label downstream, ADR 1031) may reword named keys of
 * the stock catalogs by shipping `src/adopter/i18n/overrides/<locale>.ts`, a path
 * openwop-app never writes:
 *
 *   export const overrides = {
 *     projects: { listLede: 'Jobs: each one owns a board, notes and its workflows.' },
 *     settings: { adminLede: 'Run this company account.' },
 *   } as const;
 *
 * Each override is merged over the stock catalog of that locale and namespace as
 * the catalog loads (`resources.ts` calls `applyAdopterOverrides` on the eager
 * `en` bundle, each lazy `en` namespace, each lazy locale's shell chunk and each
 * lazy locale namespace). Deep, overwrite: only the named keys change.
 *
 * The build is what keeps an override honest (`scripts/check-i18n.mjs`, check 6):
 * the key must exist upstream, the `{{param}}` set must equal the stock string's,
 * and the `auth` and `consent` namespaces (security and legal copy) cannot be
 * overridden. This module re-checks only the protected namespaces and the shape,
 * because the full catalogs it would need are lazy at runtime.
 *
 * No override directory (openwop-app itself has no `src/adopter/`) sets the
 * build constant `__ADOPTER_WORDING__` false (`vite.config.ts`), so the merge code
 * is compiled out and the stock i18n chunk is byte-identical. With the directory,
 * an empty set still leaves each catalog object as it was.
 */

/** `{ [namespace]: { [key]: string } }` for one locale. */
export type WordingOverrides = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** Namespaces carrying security or legal copy (ADR 1107 Q2). */
export const PROTECTED_WORDING_NAMESPACES: ReadonlySet<string> = new Set(['auth', 'consent']);

const PATH_RE = /\/adopter\/i18n\/overrides\/([^/]+)\.ts$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Turn the glob's `{ path → module }` map into `{ locale → overrides }`. Throws
 * (at module load = app boot) on a module without an `overrides` object, a
 * non-string value, or a protected namespace.
 */
export function collectAdopterOverrides(modules: Readonly<Record<string, unknown>>): Record<string, WordingOverrides> {
  const out: Record<string, WordingOverrides> = {};
  for (const path of Object.keys(modules).sort()) {
    const locale = PATH_RE.exec(path)?.[1];
    if (!locale) continue;
    const mod = modules[path];
    const raw = isRecord(mod) ? mod.overrides : undefined;
    if (!isRecord(raw)) throw new Error(`adopter wording '${locale}': overrides/${locale}.ts must export an 'overrides' object (ADR 1107 D3)`);
    const byNs: Record<string, Readonly<Record<string, string>>> = {};
    for (const [ns, keys] of Object.entries(raw)) {
      if (PROTECTED_WORDING_NAMESPACES.has(ns)) {
        throw new Error(`adopter wording '${locale}': the '${ns}' namespace cannot be overridden (ADR 1107 D3)`);
      }
      if (!isRecord(keys)) throw new Error(`adopter wording '${locale}/${ns}': must map keys to strings (ADR 1107 D3)`);
      const strings: Record<string, string> = {};
      for (const [key, value] of Object.entries(keys)) {
        if (typeof value !== 'string') throw new Error(`adopter wording '${locale}/${ns}:${key}': value must be a string (ADR 1107 D3)`);
        strings[key] = value;
      }
      byNs[ns] = strings;
    }
    out[locale] = byNs;
  }
  return out;
}

/**
 * Merge `locale`'s overrides for `ns` over `messages`. Returns `messages` itself
 * (the same object) when there is nothing to override.
 */
export function applyAdopterOverrides(
  all: Readonly<Record<string, WordingOverrides>>,
  locale: string,
  ns: string,
  messages: Record<string, unknown>,
): Record<string, unknown> {
  const own = all[locale]?.[ns];
  if (!own || Object.keys(own).length === 0) return messages;
  return { ...messages, ...own };
}

/** The adopter's wording overrides by locale (none in openwop-app). Pure, so the
 *  stock build, where `resources.ts` never reads it, drops this module entirely. */
export const ADOPTER_WORDING_OVERRIDES: Readonly<Record<string, WordingOverrides>> = /* @__PURE__ */ collectAdopterOverrides(
  import.meta.glob('/src/adopter/i18n/overrides/*.ts', { eager: true }),
);
