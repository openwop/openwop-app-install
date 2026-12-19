/**
 * ADR 1237 P2 — agent handoff schemas compile once per process, keyed by the
 * whole per-pack compile sequence (src/packs/agentSchemaValidatorCache.ts).
 *
 * Red when: a re-boot recompiles an identical pack (1); two packs that reuse a
 * `$id` for different schemas share a validator (2); a pack's later schema can
 * no longer `$ref` an earlier one after a partial cache hit (3); a broken schema
 * stops throwing once something was cached (4).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SchemaCompileChain, __clearAgentSchemaCache, agentSchemaCacheStats } from '../src/packs/agentSchemaValidatorCache.js';

const compile = (chain: SchemaCompileChain, schema: object) => chain.compile(JSON.stringify(schema), schema);

const task = { $id: 'https://example.test/task', type: 'object', required: ['a'], properties: { a: { type: 'string' } } };
const ret = { $id: 'https://example.test/return', type: 'object', properties: { task: { $ref: 'https://example.test/task' } }, required: ['task'] };

beforeEach(() => __clearAgentSchemaCache());

describe('ADR 1237 P2 — agent schema compile cache', () => {
  it('1. an identical pack compiled again reuses the validators', () => {
    const a = new SchemaCompileChain();
    const fa = [compile(a, task).fn, compile(a, ret).fn];
    const b = new SchemaCompileChain();
    const fb = [compile(b, task).fn, compile(b, ret).fn];
    expect(fb).toEqual(fa);
    expect(fb[0]).toBe(fa[0]);
    expect(agentSchemaCacheStats()).toMatchObject({ entries: 2, hits: 2, misses: 2 });
  });

  it('2. two packs reusing one $id for different schemas never share a validator', () => {
    const one = { $id: 'https://example.test/shared', type: 'object', required: ['x'] };
    const two = { $id: 'https://example.test/shared', type: 'object', required: ['y'] };
    const a = compile(new SchemaCompileChain(), one).fn;
    const b = compile(new SchemaCompileChain(), two).fn;
    expect(a({ x: 1 })).toBe(true);
    expect(a({ y: 1 })).toBe(false);
    expect(b({ y: 1 })).toBe(true);
    expect(b({ x: 1 })).toBe(false);
  });

  it('3. after a cache hit, a new later schema can still $ref the earlier one', () => {
    compile(new SchemaCompileChain(), task); // cache the first step only
    const chain = new SchemaCompileChain();
    compile(chain, task); // hit
    const { fn } = compile(chain, ret); // miss: rebuilt instance must know https://example.test/task
    expect(fn({ task: { a: 'ok' } })).toBe(true);
    expect(fn({ task: { a: 1 } })).toBe(false);
  });

  it('3b. a different first schema with the same $id leads to a different second validator', () => {
    const chainA = new SchemaCompileChain();
    compile(chainA, task);
    const fa = compile(chainA, ret).fn;
    const chainB = new SchemaCompileChain();
    compile(chainB, { ...task, properties: { a: { type: 'number' } } });
    const fb = compile(chainB, ret).fn;
    expect(fa({ task: { a: 'ok' } })).toBe(true);
    expect(fb({ task: { a: 'ok' } })).toBe(false);
    expect(fb({ task: { a: 1 } })).toBe(true);
  });

  it('4. an invalid schema throws every time, and is never cached', () => {
    const bad = { type: 'not-a-type' };
    expect(() => compile(new SchemaCompileChain(), bad)).toThrow();
    expect(() => compile(new SchemaCompileChain(), bad)).toThrow();
    expect(agentSchemaCacheStats().entries).toBe(0);
  });
});
