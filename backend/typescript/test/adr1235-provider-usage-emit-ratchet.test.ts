/**
 * ADR 1235 D1 (RCOST-1) — the invariant that lets the cost fold classify a
 * replay fork's `provider.usage` as inherited spend.
 *
 * `isInheritedSpend` (`observability/costEmitter.ts`) counts EVERY
 * `provider.usage` event on a `forkMode: 'replay'` run as inherited. That is
 * honest only while no emit site can make a LIVE provider call inside a replay
 * fork. ADR 1235 D1 chose to keep the `forkMode` classification and pin the
 * invariant it rests on, instead of adding a second classifier beside it.
 *
 *  1. Every source site that emits a `provider.usage` event is listed below
 *     with its reason. The set must match exactly, so a new emit site (an
 *     embedding, realtime-voice, MCP sampling or tool-loop dispatch) is red
 *     until someone decides whether it can run inside a replay fork.
 *  2. In `aiProviders/aiProvidersHost.ts`, every function that calls
 *     `emitProviderUsage` is listed. Each live dispatcher among them is reached
 *     only through the replay gate: as the `live` callback of `viaReplayLane`
 *     (which serves the recorded invocation or refuses when
 *     `replayInvocationsFromRunId` is set), or from `callAI` after its
 *     "a source miss is not authority to dispatch" throw.
 *  3. The one bypass is the local `mock` provider's scripted tool round in
 *     `callAIWithTools`, a test seam with no external spend (ADR 1226 D4's
 *     residual, narrowed to this seam by ADR 1235).
 *
 * The behaviour half ("a replay fork makes no live provider call") is
 * `adr1001-byok-replay-zero-live-calls.test.ts`; this file pins the shape that
 * keeps that test representative.
 *
 * Sabotage witnesses: a `'provider.usage'` constant in a src file, or a
 * `ctx.emit('provider.usage', …)` in a repo pack, reds the literal census;
 * adding `await scope.emit('provider.usage', {})` to any unlisted src file
 * reds the emit-site case; calling `dispatchPlain` outside callAI, calling
 * `dispatchByokTools` directly (not as a viaReplayLane callback), or removing
 * callAI's source-miss throw reds the gate case.
 *
 * A pack installed from the registry (outside this repo) is covered at run
 * time instead: the node's `ctx.emit` refuses host-reserved types
 * (`HOST_RESERVED_EMIT_TYPES` in executor/normaliseEmitArgs.ts), in both the
 * positional and the object form. The last case here pins that (sabotage:
 * emptying the set reds it).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { HOST_RESERVED_EMIT_TYPES, normaliseEmitArgs } from '../src/executor/normaliseEmitArgs.js';
import { stripComments } from './helpers/stripComments.js';

const SRC = join(__dirname, '..', 'src');
const HOST = join(SRC, 'aiProviders', 'aiProvidersHost.ts');

/** file (relative to src/) → [emit sites, why it cannot charge live spend to a replay fork]. */
const EMIT_SITES: Record<string, [number, string]> = {
  'aiProviders/aiProvidersHost.ts': [4, 'emitProviderUsage (live, behind the replay gate, case 2) + the three replay re-emits of the SOURCE run\'s recorded payload (inherited by definition): two in viaReplayLane, one in the Google native lane\'s serveToolsInvocation'],
  'host/workforceHistory.ts': [1, 'writes a synthetic demo history straight into the event log; never executes, never a fork'],
  'routes/testSeam.ts': [1, 'test-only seam route, mounted only under the test-seam gate'],
};

/** Functions in aiProvidersHost.ts that call emitProviderUsage → how they are gated. */
const USAGE_CALLERS: Record<string, string> = {
  callAIWithTools: 'mock scripted tool round only: a local test seam with no external spend (the stated residual)',
  dispatchByokTools: 'viaReplayLane live callback',
  dispatchManagedPlain: 'viaReplayLane live callback',
  dispatchManagedTools: 'viaReplayLane live callback',
  dispatchPlain: 'callAI after the source-miss throw (directly and via dispatchStructured)',
};
const VIA_REPLAY_LANE = ['dispatchByokTools', 'dispatchManagedPlain', 'dispatchManagedTools'];
/**
 * The Google native tools lane (ADR 1002 / ADR 1142) owns its own replay: it
 * calls dispatchByokTools directly, but only AFTER an `if
 * (scope.replayInvocationsFromRunId)` block that serves a record or refuses, and
 * never falls through (its last statement is `nativeReplayInvalid()`, typed
 * `never`). Checked structurally below.
 */
const NATIVE_LANE: Record<string, string> = { dispatchByokTools: 'viaNativeToolsLane' };
/** dispatchPlain and its structured wrappers may be referenced only from these functions. */
const CALL_AI_CHAIN: Record<string, readonly string[]> = {
  dispatchPlain: ['callAI', 'dispatchStructured', 'dispatchStructuredLegacy'],
  dispatchStructured: ['callAI'],
  dispatchStructuredLegacy: ['dispatchStructured'],
};
const CALL_AI_GATE = /if\s*\(\s*scope\.replayInvocationsFromRunId\s*&&\s*!mockProgramPending\s*\)\s*throw\s+replayInvocationSourceMissing/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === '__tests__') continue;
      out.push(...walk(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts') && !/\.(test|spec)\.ts$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

const EMIT = /\b(?:emit|ev)\(\s*['"]provider\.usage['"]|\btype:\s*['"]provider\.usage['"]/g;

interface Ref { fn: string; inViaReplayLaneCallback: boolean; pos: number }

/** Every call of `name` in the host file, with its enclosing top-level function. */
function callsOf(sf: ts.SourceFile, name: string): Ref[] {
  const refs: Ref[] = [];
  const visit = (node: ts.Node, fn: string, inLane: boolean): void => {
    const nextFn = ts.isFunctionDeclaration(node) && node.name ? node.name.text : fn;
    const nextLane = inLane;
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf);
      if (callee === name) refs.push({ fn, inViaReplayLaneCallback: inLane, pos: node.getStart(sf) });
      if (callee === 'viaReplayLane') {
        node.expression.forEachChild((c) => visit(c, nextFn, nextLane));
        node.arguments.forEach((arg, i) => visit(arg, nextFn, i === 3 && ts.isArrowFunction(arg)));
        return;
      }
    }
    node.forEachChild((c) => visit(c, nextFn, nextLane));
  };
  visit(sf, '<module>', false);
  return refs;
}

function functionDecl(sf: ts.SourceFile, name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  sf.forEachChild((n) => { if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = n; });
  if (!found) throw new Error(`aiProvidersHost.ts has no function ${name}`);
  return found;
}

const REPO = join(__dirname, '..', '..', '..');

/** Every source file under src/, packs/ and examples/ (packs run node code that can `ctx.emit`). */
function walkAll(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkAll(p, ext));
    else if (ext.test(name) && !/\.(test|spec)\.[mc]?[jt]s$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * Review (F7): the emit-form regex cannot see the type held in a constant, a
 * quoted key or a template, and src/ is not the only code that emits: a node
 * pack calls `ctx.emit(type, …)` and the executor passes the type through. So
 * every `'provider.usage'` string literal in src/, packs/ and examples/ is
 * counted per file and pinned. A new literal anywhere (a reader, a constant, a
 * pack emit) is red until it is classified here; an emit must then also join
 * EMIT_SITES with its replay-gate reason.
 */
const LITERAL_SITES: Record<string, [number, string]> = {
  'backend/typescript/src/aiProviders/aiProvidersHost.ts': [5, 'the 4 EMIT_SITES emits + 1 read of the source run\'s recorded usage event'],
  'backend/typescript/src/host/workforceHistory.ts': [1, 'EMIT_SITES: synthetic demo history'],
  'backend/typescript/src/routes/testSeam.ts': [1, 'EMIT_SITES: test-only seam'],
  'backend/typescript/src/observability/costEmitter.ts': [1, 'reader: the cost fold'],
  'backend/typescript/src/executor/normaliseEmitArgs.ts': [1, 'the refusal: HOST_RESERVED_EMIT_TYPES (a node may not emit it)'],
  'backend/typescript/src/host/evals/cost.ts': [1, 'reader: eval trial cost'],
  'backend/typescript/src/host/evals/efficiency.ts': [1, 'reader: the efficiency metric\'s excluded-type set'],
  'backend/typescript/src/host/evals/agentEvalRun.ts': [1, 'reader: eval run token tally'],
};

describe('ADR 1235 D1 — provider.usage emit sites cannot charge live spend to a replay fork', () => {
  it('every provider.usage string literal in src, packs and examples is classified (exact counts)', () => {
    const files = [
      ...walkAll(SRC, /\.ts$/),
      ...walkAll(join(REPO, 'packs'), /\.(mjs|cjs|js|ts)$/),
      ...walkAll(join(REPO, 'examples'), /\.(mjs|cjs|js|ts)$/),
    ];
    const seen: Record<string, number> = {};
    for (const file of files) {
      const n = (stripComments(readFileSync(file, 'utf8')).match(/['"`]provider\.usage['"`]/g) ?? []).length;
      if (n > 0) seen[relative(REPO, file)] = n;
    }
    expect(seen).toEqual(Object.fromEntries(Object.entries(LITERAL_SITES).map(([f, [n]]) => [f, n])));
    for (const [, reason] of Object.values(LITERAL_SITES)) expect(reason.length).toBeGreaterThan(10);
  });

  it('every provider.usage emit site in src is listed with its reason (exact set and counts)', () => {
    const seen: Record<string, number> = {};
    for (const file of walk(SRC)) {
      const n = (stripComments(readFileSync(file, 'utf8')).match(EMIT) ?? []).length;
      if (n > 0) seen[relative(SRC, file)] = n;
    }
    const expected = Object.fromEntries(Object.entries(EMIT_SITES).map(([f, [n]]) => [f, n]));
    expect(seen).toEqual(expected);
    for (const [, reason] of Object.values(EMIT_SITES)) expect(reason.length).toBeGreaterThan(20);
  });

  it('every emitProviderUsage caller is listed, and each live dispatcher is reached only through the replay gate', () => {
    const src = readFileSync(HOST, 'utf8');
    const sf = ts.createSourceFile(HOST, src, ts.ScriptTarget.Latest, true);

    const callers = new Set(callsOf(sf, 'emitProviderUsage').map((r) => r.fn));
    expect([...callers].sort()).toEqual(Object.keys(USAGE_CALLERS).sort());

    // The mock bypass stays a mock: callAIWithTools emits only inside the mock branch.
    const withTools = functionDecl(sf, 'callAIWithTools');
    for (const r of callsOf(sf, 'emitProviderUsage').filter((x) => x.fn === 'callAIWithTools')) {
      // The innermost if-statement that contains the call.
      let guard = '';
      const inside = (node: ts.Node): boolean => r.pos >= node.getStart(sf) && r.pos < node.getEnd();
      const find = (node: ts.Node): void => {
        if (!inside(node)) return;
        // Only the THEN branch counts: an emit in the else of the mock check is not the mock seam.
        if (ts.isIfStatement(node) && inside(node.thenStatement)) guard = node.expression.getText(sf);
        node.forEachChild(find);
      };
      find(withTools);
      expect(guard).toMatch(/req\.provider\s*===\s*'mock'/);
    }

    for (const d of VIA_REPLAY_LANE) {
      const refs = callsOf(sf, d);
      expect(refs.length, `${d} is called`).toBeGreaterThan(0);
      for (const r of refs) {
        if (!r.inViaReplayLaneCallback && NATIVE_LANE[d] === r.fn) continue; // checked below
        expect(r.inViaReplayLaneCallback, `${d} called in ${r.fn} outside a viaReplayLane live callback`).toBe(true);
      }
    }

    // The native lane: its replay block comes first and never falls through.
    for (const [d, lane] of Object.entries(NATIVE_LANE)) {
      const fn = functionDecl(sf, lane);
      const stmts = fn.body?.statements ?? ts.factory.createNodeArray<ts.Statement>();
      const gateIdx = stmts.findIndex((st) => ts.isIfStatement(st) && st.expression.getText(sf) === 'scope.replayInvocationsFromRunId');
      expect(gateIdx, `${lane} keeps its replay block`).toBeGreaterThan(-1);
      const gate = stmts[gateIdx];
      if (!gate || !ts.isIfStatement(gate)) throw new Error('unreachable');
      expect(gate.elseStatement, `${lane}'s replay block has no else`).toBeUndefined();
      const then = gate.thenStatement;
      const lastOf = (st: ts.Statement): ts.Statement | undefined => (ts.isBlock(st) ? st.statements[st.statements.length - 1] : st);
      const isRefusal = (st: ts.Statement | undefined): boolean => st !== undefined && (ts.isThrowStatement(st) || (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && st.expression.expression.getText(sf) === 'nativeReplayInvalid'));
      // ADR 1238 wraps the block to log native_replay_refused: a try (no finally)
      // whose body ends in a refusal and whose catch ends in a rethrow still
      // never falls through. A catch that swallows, or a finally, does not count.
      const endsInRefusal = (st: ts.Statement | undefined): boolean => isRefusal(st) || (st !== undefined && ts.isTryStatement(st) && !st.finallyBlock
        && isRefusal(lastOf(st.tryBlock)) && st.catchClause !== undefined && ts.isThrowStatement(lastOf(st.catchClause.block) ?? st.catchClause.block));
      const exits = endsInRefusal(lastOf(then));
      expect(exits, `${lane}'s replay block ends in a refusal`).toBe(true);
      expect(functionDecl(sf, 'nativeReplayInvalid').type?.getText(sf), 'nativeReplayInvalid never returns').toBe('never');
      for (const r of callsOf(sf, d).filter((x) => x.fn === lane)) expect(r.pos, `${d} in ${lane} comes after the replay block`).toBeGreaterThan(gate.getEnd());
    }

    for (const [d, allowed] of Object.entries(CALL_AI_CHAIN)) {
      const refs = callsOf(sf, d);
      expect(refs.length, `${d} is called`).toBeGreaterThan(0);
      for (const r of refs) expect(allowed, `${d} called from ${r.fn}`).toContain(r.fn);
    }

    // callAI refuses a source miss before it dispatches anything live.
    const callAI = functionDecl(sf, 'callAI');
    const body = callAI.getText(sf);
    const gate = body.search(CALL_AI_GATE);
    expect(gate, 'callAI keeps its source-miss throw').toBeGreaterThan(-1);
    const firstDispatch = Math.min(
      ...['dispatchPlain(', 'dispatchStructured('].map((s) => body.indexOf(s)).filter((i) => i >= 0),
    );
    expect(gate).toBeLessThan(firstDispatch);
  });

  it('a node cannot emit provider.usage, in either form (the registry-pack path, ADR 1235 D1)', () => {
    expect(HOST_RESERVED_EMIT_TYPES.has('provider.usage')).toBe(true);
    expect(() => normaliseEmitArgs('provider.usage', { tokens: 1 })).toThrow(/written by the host only/);
    expect(() => normaliseEmitArgs({ type: 'provider.usage', payload: {} }, undefined)).toThrow(/written by the host only/);
    expect(() => normaliseEmitArgs({ kind: 'provider.usage', data: {} }, undefined)).toThrow(/written by the host only/);
    expect(normaliseEmitArgs('node.progress', { pct: 1 })).toEqual({ type: 'node.progress', payload: { pct: 1 } });
  });
});
