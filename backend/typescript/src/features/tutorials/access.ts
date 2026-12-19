/**
 * Core-shrink Wave 1 (ADR 1241 P5, W1d) — the tutorials toggle.
 *
 * `tutorials` left core as a standalone feature. The toggle (= the feature id and
 * the surface id) defaults ON, so the stock distribution behaves as it did while
 * tutorials was core. Every lane that reaches the feature resolves it (ADR 1106
 * D3.5): the routes through `requireFeatureEnabled`, the Tutor's tools through
 * `resolveFeatureAccess`, and `ctx.features.tutorials` through the surface gate.
 *
 * `feature.ts` spells the id literally too, because gen-distribution's toggle
 * catalog reads string literals only.
 */
export const TUTORIALS_TOGGLE = 'tutorials';
export const TUTORIALS_LABEL = 'Tutorials';
