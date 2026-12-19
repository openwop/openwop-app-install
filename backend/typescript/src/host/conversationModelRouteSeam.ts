/**
 * Core-shrink S3 (ADR 1241 Wave 0) — the conversation model-ROUTE seam.
 *
 * The chat exchange asks one question per turn: "did a router choose a model for
 * this exchange?" (ADR 1016 D3). Before this seam the three chat modules
 * (`conversationExchange`, `conversationToolLoop`, `exchange/dispatchTurn`)
 * imported the `model-router` feature to answer it, so a governance feature
 * (moved to a sellable bundle by ADR 0820 §8.2) compiled into every build.
 *
 * Now the host holds a resolver pointer whose default answers `null`, which is
 * exactly what `resolveTurnModelRoute` answers when model-router is switched off:
 * the turn keeps the conversation's own model (run inputs, a member's exchange
 * override, a legacy stamp, the same-provider class tier; all decided by
 * `host/conversationModelTarget.ts`, which stays in core). The model-router
 * feature registers its resolver from `feature.ts`. Core never imports it
 * (the `toolResultTransform` / `entitlementSeam` inversion shape).
 *
 * Replay: the route is decided per exchange and never stamped; a chat exchange
 * is never re-dispatched (replay reads the recorded turn, `:fork` copies the
 * transcript), so this seam adds no replay surface. What answered is recorded by
 * `host/turnAttribution.ts`.
 *
 * BEST-EFFORT, like the resolver it fronts: a throwing resolver keeps the
 * conversation's own model and never breaks the turn.
 */
import type { DispatchInputs } from './routableProviders.js';
import type { RoutingTarget } from './conversationModelTarget.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.conversationModelRouteSeam');

/** What a chat exchange knows about its turn. */
export interface TurnRouteInput {
  tenantId: string;
  /** The run's inputs (`provider`, `credentialRef`) — the conversation's own binding. */
  runInputs: DispatchInputs;
  /** The provider list the BYOK dispatch guard judges (`CREDENTIAL_PROVIDERS`),
   *  passed in so a resolver never imports the provider host. */
  credentialProviders: readonly string[];
  userText: string;
  /** SERVER-derived (`ConversationMeta.type`), never client-asserted (ADR 0130 Phase 6). */
  conversationKind?: string | undefined;
  /** The turn's REAL attachment presence (image/file parts). */
  hasAttachment?: boolean;
}

export type ConversationModelRouteResolver = (input: TurnRouteInput) => Promise<RoutingTarget | null>;

/** No router composed (or none registered): keep the conversation's own model. */
const NO_ROUTE: ConversationModelRouteResolver = async () => null;

let current: ConversationModelRouteResolver = NO_ROUTE;

/** Feature registration seam — called at boot by the model-router feature. */
export function registerConversationModelRouteResolver(fn: ConversationModelRouteResolver): void {
  current = fn;
}

/** True when a router has registered (test + diagnostics only). */
export function hasConversationModelRouteResolver(): boolean {
  return current !== NO_ROUTE;
}

/** Test-only: back to the unregistered default. */
export function __resetConversationModelRouteResolver(): void {
  current = NO_ROUTE;
}

/** This exchange's route, or `null` to keep the conversation's own model. */
export async function resolveConversationTurnRoute(input: TurnRouteInput): Promise<RoutingTarget | null> {
  try {
    return await current(input);
  } catch (e) {
    log.warn('model_route_resolver_threw', { tenantId: input.tenantId, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}
