/**
 * Core-shrink Wave 2 (ADR 1241 P5) — the assistant's toggle id and label, the one
 * place every lane that resolves it reads them from: the routes
 * (`requireFeatureEnabled`), the chat tools (`resolveFeatureAccess`), the loop
 * workflows' run-start gate, and `ctx.features.assistant` (whose surface id is the
 * same string).
 */
export const ASSISTANT_TOGGLE = 'assistant';
export const ASSISTANT_LABEL = 'Assistant';
