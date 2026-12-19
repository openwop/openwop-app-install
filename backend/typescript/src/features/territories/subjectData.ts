/**
 * ADR 1241 Q5 — the territories feature's eraser-only entry.
 *
 * A distribution that once deployed territories and later drops it still holds
 * territory rows, so its subject eraser and exporter must keep shipping. The
 * generated distribution registry imports this module (and nothing else of the
 * feature: no routes, toggle or UI) and calls `registerSubjectData()`.
 * `feature.ts` registers the same functions when the feature is composed;
 * registration is idempotent.
 */
export { registerTerritoryErasure as registerSubjectData } from './erasure.js';
