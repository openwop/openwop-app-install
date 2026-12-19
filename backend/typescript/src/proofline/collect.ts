/**
 * ADR 1237 E3 — read every registry start-up filled into a {@link HostManifest}.
 *
 * Call AFTER `createApp` has returned, in the same process. Each section reuses
 * the accessor today's whole-app tests already call, so the manifest and those
 * tests read the same registry:
 *
 *  - stores     `buildDataCatalog` (adr1169-data-catalog, adr1182 ratchet),
 *               `registeredHostExtNamespaces`, `registeredTenantPurgeHookIds`;
 *  - routes     the Express `_router` walk of adr1185-iso10, widened to every route;
 *  - dsar       `registeredSubjectEraserIds` + `listSubjectExporters` (adr1170 case 7);
 *  - orgDelete  `ORG_DELETE_OWN_CASCADE` + `listOrgDeletedHooks` (adr1191 M5);
 *  - features   `BACKEND_FEATURES` + the toggle registry (feature-dependency-parity);
 *  - packPins   `getFeaturePacks` per feature (ADR 0194 P2);
 *  - settings   the OPENWOP_* names the emitter saw read during boot;
 *  - hostSlots  `createHostAdapterSuite` keys (host-slot-table).
 *
 * The collector does not judge; `assertManifestShape` refuses an empty section.
 */
import type { Express } from 'express';
import { buildDataCatalog, PURGE_HOOK_EXTERNAL_STORES } from '../host/dataCatalog.js';
import {
  HOSTEXT_VALUE_CAP_EXEMPT, hostExtValueCapBytes, registeredHostExtNamespaces, registeredTenantNamespaces,
  registeredTenantPurgeHookIds,
} from '../host/hostExtPersistence.js';
import { registeredSubjectEraserIds } from '../host/subjectErasure.js';
import { listSubjectExporters } from '../host/subjectExport.js';
import { listOrgDeletedHooks, ORG_DELETE_OWN_CASCADE } from '../host/accessControlService.js';
import { BACKEND_FEATURES } from '../features/index.js';
import { getFeatureDependencies, getFeaturePacks, getFeatureRecommends, listToggleDefaults } from '../host/featureToggles/registry.js';
import { createHostAdapterSuite } from '../host/index.js';
import { openStorage } from '../storage/index.js';
import { MANIFEST_SECTIONS, MANIFEST_VERSION, type HostManifest, type ManifestCatalog } from './manifest.js';

const ORG_TARGET = 'access-orgs';
const uniqSorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

/** The mount prefix of an `app.use('/x', router)` layer, read from its regexp
 *  (Express 4 / path-to-regexp 0.1). Same reading as adr1185-iso10's walker. */
function mountPrefix(layer: { regexp?: unknown; keys?: unknown }): string {
  const re = layer.regexp;
  if (!(re instanceof RegExp) || Reflect.get(re, 'fast_slash') === true) return '';
  const keys = Array.isArray(layer.keys) ? layer.keys : [];
  let i = 0;
  const body = re.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\(\?:\\\/\(\[\^\/\]\+\?\)\)/g, () => {
      const k: unknown = keys[i++];
      const name: unknown = k !== null && typeof k === 'object' ? Reflect.get(k, 'name') : undefined;
      return `/:${typeof name === 'string' || typeof name === 'number' ? String(name) : '?'}`;
    })
    .replace(/\\\//g, '/');
  return /^(?:\/[\w.:-]+)+$/.test(body) ? body : `<${re.source}>`;
}

type Layer = {
  route?: { path?: unknown; methods?: Record<string, boolean>; stack?: Array<{ name?: unknown; handle?: unknown }> };
  handle?: { stack?: Layer[] };
  regexp?: unknown;
  keys?: unknown;
};

export function collectRoutes(app: Express): HostManifest['routes'] {
  const router: unknown = Reflect.get(app, '_router');
  const stack: unknown = (typeof router === 'function' || (typeof router === 'object' && router !== null)) ? Reflect.get(router, 'stack') : undefined;
  const out = new Map<string, HostManifest['routes'][number]>();
  const handlerName = (h: { name?: unknown; handle?: unknown }): string => {
    const fn = h.handle;
    const n = typeof fn === 'function' ? fn.name : (typeof h.name === 'string' ? h.name : '');
    return n && n !== 'anonymous' ? n.replace(/^bound /, '') : '<anon>';
  };
  const walk = (layers: Layer[], prefix: string): void => {
    for (const l of layers) {
      if (l.route) {
        const methods = Object.keys(l.route.methods ?? {}).filter((m) => m !== '_all').map((m) => m.toUpperCase());
        if (l.route.methods?._all) methods.push('ALL');
        const paths = Array.isArray(l.route.path) ? l.route.path : [l.route.path];
        const handlers = l.route.stack ?? [];
        const guards = handlers.slice(0, -1).map(handlerName);
        for (const p of paths) {
          const path = typeof p === 'string' ? `${prefix}${p}` : p instanceof RegExp ? `${prefix ? `${prefix}|` : ''}<${p.source}>` : `${prefix}<?>`;
          for (const method of methods) out.set(`${method} ${path}`, { method, path, guards });
        }
      }
      if (Array.isArray(l.handle?.stack)) walk(l.handle.stack, `${prefix}${mountPrefix(l)}`);
    }
  };
  walk(Array.isArray(stack) ? (stack as Layer[]) : [], '');
  return [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
}

export async function collectHostManifest(opts: { app: Express; settingsRead: Iterable<string> }): Promise<HostManifest> {
  // JSON round trip: the catalog as it would be written to docs/data-catalog.json.
  const catalog = JSON.parse(JSON.stringify(buildDataCatalog())) as ManifestCatalog;
  const registered = uniqSorted(registeredHostExtNamespaces());
  const tenantScoped = new Set(registeredTenantNamespaces());
  const hooks = listOrgDeletedHooks().map((h) => ({
    id: h.id,
    ...(h.collections ? { collections: [...h.collections] } : {}),
    ...(h.keyedByOrg !== undefined ? { keyedByOrg: typeof h.keyedByOrg === 'boolean' ? h.keyedByOrg : [...h.keyedByOrg] } : {}),
  })).sort((a, b) => a.id.localeCompare(b.id));
  const keyedByOrg = new Set(hooks.flatMap((h) => (h.keyedByOrg === true ? h.collections ?? [] : Array.isArray(h.keyedByOrg) ? h.keyedByOrg : [])));
  const byNs = new Map(catalog.entries.map((e) => [e.namespace, e]));
  const capBytes = hostExtValueCapBytes();
  const facts = registered.map((namespace) => {
    const refs = byNs.get(namespace)?.declaration?.references ?? [];
    return {
      namespace,
      valueCapBytes: capBytes,
      capExempt: HOSTEXT_VALUE_CAP_EXEMPT.has(namespace),
      tenantScoped: tenantScoped.has(namespace),
      orgKeyed: keyedByOrg.has(namespace) || refs.some((r) => r.target === ORG_TARGET && (r.onDelete === 'cascade' || r.onDelete === 'unlink')),
    };
  });

  const exp = listSubjectExporters();
  const toggles = new Map(listToggleDefaults().map((t) => [t.id, t]));
  const features = BACKEND_FEATURES.map((f) => {
    const t = toggles.get(f.id);
    return {
      id: f.id,
      dependsOn: uniqSorted([...(f.dependsOn ?? []), ...getFeatureDependencies(f.id)]),
      recommends: uniqSorted(getFeatureRecommends(f.id)),
      toggle: t ? { status: String(t.status), ...(t.category ? { category: t.category } : {}) } : null,
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const packPins = features.flatMap((f) => getFeaturePacks(f.id).map((p) => ({ feature: f.id, name: p.name, version: p.version })))
    .sort((a, b) => `${a.feature}\0${a.name}`.localeCompare(`${b.feature}\0${b.name}`));

  const slotStorage = await openStorage('memory://');
  let hostSlots: string[];
  try { hostSlots = Object.keys(createHostAdapterSuite({ storage: slotStorage })).sort(); } finally { await slotStorage.close(); }

  return {
    manifestVersion: MANIFEST_VERSION,
    sections: [...MANIFEST_SECTIONS],
    stores: { catalog, registered, tenantPurgeHooks: uniqSorted(registeredTenantPurgeHookIds()), externalPurgeStores: uniqSorted(PURGE_HOOK_EXTERNAL_STORES), facts },
    routes: collectRoutes(opts.app),
    dsar: {
      erasers: uniqSorted(registeredSubjectEraserIds()),
      exporters: exp.exporters.map((e) => ({ id: e.id, mirrors: uniqSorted(e.mirrors) })).sort((a, b) => a.id.localeCompare(b.id)),
      exemptions: exp.exemptions.sort((a, b) => a.eraser.localeCompare(b.eraser)),
    },
    orgDelete: { ownCascade: uniqSorted(ORG_DELETE_OWN_CASCADE), hooks },
    features,
    packPins,
    settings: uniqSorted([...opts.settingsRead].filter((k) => k.startsWith('OPENWOP_'))),
    hostSlots,
  };
}
