/**
 * Core-shrink S3 (ADR 1241 Wave 0) — the conversation model-route seam.
 *
 * Breaks if:
 *  - the unregistered default stops answering `null` (a slim build without
 *    model-router would route, or throw, instead of keeping the chosen model);
 *  - the registered seam answers anything but what model-router's own
 *    `resolveTurnModelRoute` answers for the same turn (routing parity);
 *  - the boot path stops wiring the router (`registerRoutes` must register it);
 *  - a throwing resolver breaks the turn instead of keeping the own model;
 *  - the model a conversation dispatches on stops being replay/fork-stable: the
 *    same run (or its `:fork` metadata copy) must resolve the same target, with
 *    or without a router registered, legacy stamp included;
 *  - a chat module imports the model-router feature again.
 * The end-to-end leg (an exchange with no router registered answers on the own
 * model) lives in `adr1016-model-router-per-turn.test.ts`.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { setRouterConfig, setRouterEnabled } from '../src/features/model-router/configService.js';
import { resolveTurnModelRoute } from '../src/features/model-router/resolveRoute.js';
import { modelRouterFeature, wireModelRouterSeam } from '../src/features/model-router/feature.js';
import {
  __resetConversationModelRouteResolver,
  hasConversationModelRouteResolver,
  registerConversationModelRouteResolver,
  resolveConversationTurnRoute,
  type TurnRouteInput,
} from '../src/host/conversationModelRouteSeam.js';
import { resolveConversationModelTarget } from '../src/host/conversationModelTarget.js';
import type { RouteDeps } from '../src/routes/registerAllRoutes.js';

const T = 'cs-s3-tenant';
const T_OFF = 'cs-s3-tenant-off';
const BIG = 'claude-opus-5-5';
const OWN = 'claude-haiku-4-5';
const LONG = 'Explain this in depth. '.repeat(200);
const PROVIDERS = ['anthropic', 'openai', 'google'];
const BYOK = { provider: 'anthropic', credentialRef: 'byok:anthropic' };

const turns: TurnRouteInput[] = [
  { tenantId: T, runInputs: BYOK, credentialProviders: PROVIDERS, userText: LONG },
  { tenantId: T, runInputs: BYOK, credentialProviders: PROVIDERS, userText: 'thanks' },
  { tenantId: T, runInputs: { provider: 'anthropic' }, credentialProviders: PROVIDERS, userText: LONG }, // managed default
  { tenantId: T, runInputs: BYOK, credentialProviders: PROVIDERS, userText: LONG, conversationKind: 'group' },
  { tenantId: T, runInputs: BYOK, credentialProviders: PROVIDERS, userText: LONG, hasAttachment: true },
  { tenantId: T_OFF, runInputs: BYOK, credentialProviders: PROVIDERS, userText: LONG },
  { tenantId: 'cs-s3-no-config', runInputs: BYOK, credentialProviders: PROVIDERS, userText: LONG },
];

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  registerToggleDefault(modelRouterFeature.toggleDefault!);
  const cfg = { rules: [{ when: { kind: 'tokensOver', threshold: 1000 }, target: { provider: 'anthropic', model: BIG } }] };
  await setRouterConfig(T, 'u1', cfg);
  await setRouterEnabled(T, 'u1', true);
  await setRouterConfig(T_OFF, 'u1', cfg);
  await setRouterEnabled(T_OFF, 'u1', false);
});

afterEach(() => __resetConversationModelRouteResolver());

describe('core-shrink S3 — default (model-router absent)', () => {
  it('answers null for every turn: the conversation keeps the model it chose', async () => {
    __resetConversationModelRouteResolver();
    expect(hasConversationModelRouteResolver()).toBe(false);
    for (const t of turns) await expect(resolveConversationTurnRoute(t)).resolves.toBeNull();
  });

  it('a throwing resolver keeps the own model and never breaks the turn', async () => {
    registerConversationModelRouteResolver(async () => { throw new Error('boom'); });
    await expect(resolveConversationTurnRoute(turns[0]!)).resolves.toBeNull();
  });
});

describe('core-shrink S3 — model-router registered', () => {
  it('boot wiring: registerRoutes registers the router into the seam', () => {
    expect(hasConversationModelRouteResolver()).toBe(false);
    // The routes it mounts are not under test; a recording stub is enough.
    const deps = { app: { get() {}, post() {}, put() {}, patch() {}, delete() {}, use() {} } } as unknown as RouteDeps;
    modelRouterFeature.registerRoutes(deps);
    expect(hasConversationModelRouteResolver()).toBe(true);
  });

  it('routing parity: the seam answers exactly what resolveTurnModelRoute answers, turn by turn', async () => {
    wireModelRouterSeam();
    const viaSeam = [];
    const direct = [];
    for (const t of turns) {
      viaSeam.push(await resolveConversationTurnRoute(t));
      direct.push(await resolveTurnModelRoute(t));
    }
    expect(viaSeam).toEqual(direct);
    // Not vacuous: the matrix contains both a routed and an unrouted turn.
    expect(viaSeam[0]).toEqual({ provider: 'anthropic', model: BIG });
    expect(viaSeam[1]).toBeNull();
    expect(viaSeam[2]).toBeNull();
    expect(viaSeam[5]).toBeNull();
  });

  it('is deterministic for the same turn (no clock or random in the decision)', async () => {
    wireModelRouterSeam();
    const a = await resolveConversationTurnRoute(turns[0]!);
    const b = await resolveConversationTurnRoute(turns[0]!);
    expect(a).toEqual(b);
  });
});

describe('core-shrink S3 — replay/fork picks the same model', () => {
  const run = {
    inputs: { provider: 'anthropic', model: OWN, credentialRef: 'anthropic' },
    metadata: { modelRoute: { provider: 'anthropic', model: BIG } } as Record<string, unknown>,
  };
  const forked = { inputs: { ...run.inputs }, metadata: structuredClone(run.metadata) };

  it('the dispatch target of a run equals its fork\'s, with and without a router registered', async () => {
    const resolveFor = async (r: typeof run) => {
      const route = await resolveConversationTurnRoute({ tenantId: 'cs-s3-no-config', runInputs: r.inputs, credentialProviders: PROVIDERS, userText: 'hi' });
      return resolveConversationModelTarget({ runInputs: r.inputs, metadata: r.metadata, route });
    };
    __resetConversationModelRouteResolver();
    const absentOriginal = await resolveFor(run);
    const absentFork = await resolveFor(forked);
    wireModelRouterSeam();
    const presentOriginal = await resolveFor(run);
    const presentFork = await resolveFor(forked);
    // The legacy stamp the conversation can call is honoured either way (core code).
    expect(absentOriginal).toEqual({ provider: 'anthropic', model: BIG });
    expect(absentFork).toEqual(absentOriginal);
    expect(presentOriginal).toEqual(absentOriginal);
    expect(presentFork).toEqual(absentOriginal);
  });
});

describe('core-shrink S3 — the chat loop is closed over core', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'host');
  it.each(['conversationToolLoop.ts', 'conversationExchange.ts', 'exchange/dispatchTurn.ts', 'conversationModelTarget.ts', 'conversationModelRouteSeam.ts', 'routableProviders.ts'])(
    '%s does not import the model-router feature',
    (file) => {
      const text = readFileSync(join(src, file), 'utf8');
      expect(text).not.toMatch(/from\s+['"][^'"]*features\/model-router\//);
    },
  );
});
