/**
 * Workflow-chain pack loader + expansion (ADR 0152 / RFC 0013).
 *
 * Retires the architect's #1 risk (R2): expansion is FROZEN + deterministic, the
 * expanded definition validates (R8), and persisting it via the existing builder
 * registry resolves byte-identically (R3) — so a `:fork` replays the same DAG.
 * Exercises the real vendored pack (examples/workflow-chain-packs/market-intel-digest).
 *
 * R3 goes through DURABLE storage and a cold cache: the in-memory registry hands
 * back the same object it was given, so a same-instance read could never differ
 * (8fw5g6-pl-r3-durable was vacuous that way); another instance (the one a
 * `:fork` may land on) reads the JSON row. Sabotages witnessed (/grade-tests 8f W5,
 * 8fw5g6-pl-*): an unfrozen config, params dropped from the id (collision), a
 * non-deterministic prefix (R2), a bare-typeId rewrite, the category prettifier,
 * the single primary output, and the durable row's contents (-r3-durable-r2).
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  loadWorkflowChainPacks,
  defaultWorkflowChainPackRoots,
  getChain,
  listChains,
  expandChain,
  prettifyPackCategory,
  _resetChainRegistryForTest,
} from '../src/host/workflowChainPackLoader.js';
import { registerWorkflowDurable, getRegisteredWorkflowAsync, __resetWorkflowRegistryForTests } from '../src/host/workflowsRegistry.js';
import { setDurableStorage, tryDurableStorage } from '../src/host/durable/durableStore.js';
import { openStorage } from '../src/storage/index.js';

beforeAll(() => {
  _resetChainRegistryForTest();
  const { installed, errors } = loadWorkflowChainPacks({ roots: defaultWorkflowChainPackRoots() });
  expect(errors).toEqual([]); // the vendored pack must be schema-valid + load clean
  expect(installed.length).toBeGreaterThan(0);
});

describe('workflow-chain pack loader — discovery', () => {
  it('loads the vendored core.openwop.workflows.market-intel pack + its chain', () => {
    const entry = getChain('market-intel.digest');
    expect(entry).not.toBeNull();
    expect(entry!.packName).toBe('core.openwop.workflows.market-intel');
    expect(entry!.chain.dag.nodes.length).toBe(5); // + the ADR 1116 fetch step
    expect(listChains().some((c) => c.chain.chainId === 'market-intel.digest')).toBe(true);
  });

  it('returns null for an unknown chain', () => {
    expect(getChain('nope.missing')).toBeNull();
  });
});

// The quick gate's check (`scripts/check-pack-event-names.mjs`) must refuse what this
// loader refuses. Red if the check stops reading the schema or its result.
describe('the static chain pack check agrees with the loader', () => {
  const REPO = fileURLToPath(new URL('../../../', import.meta.url));
  const real = JSON.parse(readFileSync(join(REPO, 'examples/workflow-chain-packs/crm-ops/pack.json'), 'utf8')) as Record<string, unknown>;
  const check = (manifest: Record<string, unknown>) => {
    const root = mkdtempSync(join(tmpdir(), 'chain-pack-check-'));
    try {
      mkdirSync(join(root, 'p'));
      writeFileSync(join(root, 'p', 'pack.json'), JSON.stringify(manifest));
      const r = spawnSync(process.execPath, [join(REPO, 'scripts/check-pack-event-names.mjs'), '--packs', root], { encoding: 'utf8' });
      _resetChainRegistryForTest();
      const codes = loadWorkflowChainPacks({ roots: [root] }).errors.map((e) => e.code);
      return { status: r.status, out: `${r.stdout}${r.stderr}`, codes };
    } finally {
      rmSync(root, { recursive: true, force: true });
      _resetChainRegistryForTest();
      loadWorkflowChainPacks({ roots: defaultWorkflowChainPackRoots() });
    }
  };

  it('passes a description at the 1,024 character limit and refuses one over it, or an unknown field', () => {
    const atLimit = check({ ...real, description: 'x'.repeat(1024) });
    expect([atLimit.status, atLimit.codes], atLimit.out).toEqual([0, []]);
    const over = check({ ...real, description: 'x'.repeat(1025) });
    expect([over.status, over.codes], over.out).toEqual([1, ['workflow_chain_pack_manifest_invalid']]);
    expect(over.out).toContain('/description must NOT have more than 1024 characters');
    const unknown = check({ ...real, madeUp: true });
    expect([unknown.status, unknown.codes], unknown.out).toEqual([1, ['workflow_chain_pack_manifest_invalid']]);
  });
});

describe('workflow-chain pack loader — expansion (RFC 0013 §expansion)', () => {
  const chain = () => getChain('market-intel.digest')!.chain;

  it('RFC 0013 Path A — expands to a validated WorkflowDefinition: {{params.*}} FROZEN at expansion, ids rewritten', () => {
    const def = expandChain(chain(), { params: { topic: 'AI ops tooling' } });
    // workflowId carries the deterministic expansion id (now folds canonical params)
    expect(def.workflowId).toMatch(/^market-intel\.digest:[0-9a-f]{12}$/);
    // node ids are rewritten with the collision-free prefix; published typeIds preserved
    expect(def.nodes).toHaveLength(5);
    for (const n of def.nodes) expect(n.nodeId.startsWith('market-intel_digest_')).toBe(true);
    expect(def.nodes.map((n) => n.typeId)).toEqual([
      'market-intel.ai-discovery',
      'core.web.fetch', // ADR 1116: the chain reads the pages discovery finds
      'market-intel.voc-extraction',
      'market-intel.opportunity-scoring',
      'core.ai.chatCompletion',
    ]);
    // Path A: params are FROZEN into config at expansion time — NOT materialized
    // as run-overridable variables[]. The persisted definition is portable: it
    // carries the concrete value and ZERO {{params.*}} / {{inputs.*}} tokens.
    expect(def.variables).toBeUndefined();
    const synth = def.nodes.find((n) => n.typeId === 'core.ai.chatCompletion')!;
    const sys = (synth.config as { systemPrompt: string }).systemPrompt;
    expect(sys).toContain('AI ops tooling');     // frozen value
    expect(sys).not.toContain('{{params');       // no token survives (portability)
    expect(sys).not.toContain('{{inputs');
    // provenance anchor for re-parameterization (re-expand with new params).
    // Records the RESOLVED params frozen into the definition — provided values
    // plus any schema defaults (here `audience` defaults to '') — so re-expansion
    // reproduces byte-identically.
    expect(def.metadata?.expandedFrom).toMatchObject({
      chainId: 'market-intel.digest',
      version: chain().version,
      params: { topic: 'AI ops tooling' },
    });
    expect((def.metadata?.expandedFrom as { params: Record<string, unknown> }).params.topic).toBe('AI ops tooling');
    // edges mapped with rewritten ids; terminal node is primary; provenance kept
    expect(def.edges).toHaveLength(7); // ADR 1116: fetch + named ports into voc and scoring
    expect(def.nodes.filter((n) => n.outputRole === 'primary')).toHaveLength(1);
    expect(synth.outputRole).toBe('primary');
    expect(def.metadata?.source).toBe('workflow-chain-pack');
    expect(def.metadata?.chainId).toBe('market-intel.digest');
  });

  it('R2 — expansion is deterministic: same (chain,params) ⇒ byte-identical', () => {
    const a = expandChain(chain(), { params: { topic: 'X', audience: 'CFOs' } });
    const b = expandChain(chain(), { params: { topic: 'X', audience: 'CFOs' } });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a)); // including node-id rewrite + workflowId
  });

  it('collision-safe (RFC 0013 §expansion step 6): different params ⇒ DIFFERENT workflowId + different frozen value', () => {
    const a = expandChain(chain(), { params: { topic: 'X' } });
    const b = expandChain(chain(), { params: { topic: 'Y' } });
    // Path A freezes params into config, so the expansion id MUST fold the
    // canonical params — else two drops of the same chain with different params
    // collide on the same workflowId and overwrite each other in the owned store.
    expect(a.workflowId).not.toBe(b.workflowId);
    const sysA = (a.nodes.find((n) => n.typeId === 'core.ai.chatCompletion')!.config as { systemPrompt: string }).systemPrompt;
    const sysB = (b.nodes.find((n) => n.typeId === 'core.ai.chatCompletion')!.config as { systemPrompt: string }).systemPrompt;
    expect(sysA).toContain('X');
    expect(sysB).toContain('Y');
    expect(sysA).not.toBe(sysB);
  });

  it('R3 — persisting the expansion via the builder registry resolves identically', async () => {
    const prev = tryDurableStorage();
    setDurableStorage(await openStorage('memory://'));
    try {
      const def = expandChain(chain(), { params: { topic: 'Renewals' } });
      const expected = JSON.stringify(def);
      await registerWorkflowDurable(def);
      __resetWorkflowRegistryForTests(); // a cold instance: only the durable row remains
      const resolved = await getRegisteredWorkflowAsync(def.workflowId);
      expect(resolved).not.toBeNull();
      expect(JSON.stringify(resolved)).toBe(expected); // byte-stable through storage → :fork-safe
    } finally {
      __resetWorkflowRegistryForTests();
      setDurableStorage(prev);
    }
  });

  it('"just copy" (no params): still expands portably — no variables[], ZERO residual tokens (frozen empty)', () => {
    const def = expandChain(chain(), { params: {} });
    // no throw. Under Path A there is no run-time deferral: a missing param with
    // no schema default resolves to empty at expansion (the token is substituted
    // away, not carried). The persisted definition therefore contains NO
    // {{params.*}} / {{inputs.*}} tokens — portability holds even for the
    // form-less "copy" flow. (The reusable "fill values per run" ergonomic for
    // required params is the deferred mode — RFC 0124 / WCP4 — not Path A.)
    expect(def.variables).toBeUndefined();
    expect(JSON.stringify(def.nodes)).not.toContain('{{params.topic}}');
    expect(JSON.stringify(def.nodes)).not.toContain('{{inputs.topic}}');
    expect(def.metadata?.expandedFrom).toMatchObject({ chainId: 'market-intel.digest', params: {} });
  });

  it('R8/chain_unresolvable_typeid — an unknown typeId is rejected when a resolver is supplied', () => {
    expect(() => expandChain(chain(), { params: { topic: 'X' }, isTypeIdKnown: () => false })).toThrow(
      /chain_unresolvable_typeid/,
    );
    // and passes when the resolver knows the typeIds
    expect(() => expandChain(chain(), { params: { topic: 'X' }, isTypeIdKnown: () => true })).not.toThrow();
  });

  it('prettifyPackCategory title-cases the pack leaf and upper-cases abbreviations', () => {
    expect(prettifyPackCategory('core.openwop.workflows.exec-ops')).toBe('Exec Ops');
    expect(prettifyPackCategory('core.openwop.workflows.finance')).toBe('Finance');
    expect(prettifyPackCategory('core.openwop.workflows.market-intel')).toBe('Market Intel');
    expect(prettifyPackCategory('core.openwop.workflows.it-support')).toBe('IT Support');
    expect(prettifyPackCategory('core.openwop.workflows.people-hr')).toBe('People HR');
  });
});
