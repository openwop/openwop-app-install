/**
 * ADR 0834 D1 — the census of every place an agent tool can EXECUTE, and the firewall
 * that guards it.
 *
 * The physical exit for every builtin / feature / core agent tool is the executor built
 * by `createAgentToolProvider` / `createScopedAgentToolProvider`. Before ADR 0834 the
 * anonymous widget lane built one with no firewall at all, and four other lanes built
 * the firewall by hand-copied blocks that had already drifted. This test counts the
 * executor constructors per production file and requires each file's count to be
 * adjudicated below, with the lane firewall (`buildLaneFirewall`) it calls — so a new
 * tool-executing site fails here until someone decides what guards it.
 *
 * It also pins `buildFirewallHook(` to ONE production caller (`host/laneFirewall.ts`), so
 * the hand-copied posture block cannot come back.
 *
 * Tracker TST-DCC-1. Red when a lane stops calling `buildLaneFirewall`, stops
 * handing `firewall` to its decision point (deleting it OR commenting it out —
 * comments are stripped by the shared token scanner, #5422), a new executor
 * constructor appears unadjudicated, or `laneFirewall.ts` stops being the one
 * `buildFirewallHook(` caller (grade-tests w70 probes `fw-*`, re-witnessed at
 * d5b98aafaa by w115 `w115g2-fw-*`).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripComments, stripIfNamed } from './helpers/stripComments.js';

const SRC = join(__dirname, '..', 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== '__tests__') walk(p, out); }
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/** Code with comments removed (block, whole-line AND trailing `// …`), so a call named
 *  in prose is not counted (FW2-CD-3). `://` inside a URL string is left alone. */
function code(path: string): string {
  return stripComments(readFileSync(path, 'utf8'));
}

/** The same, for a scan of the whole tree: '' for a file that names none of `words`. */
function codeNaming(path: string, words: readonly string[]): string {
  return stripIfNamed(readFileSync(path, 'utf8'), words);
}

const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length;
const EXECUTOR = /\bcreate(?:Scoped)?AgentToolProvider\(/g;
const DEFINITION = /export function create(?:Scoped)?AgentToolProvider\(/g;
const LANE = /\bbuildLaneFirewall\(/g;

/** FW2-CD-3 — building the hook is not enough: the lane must HAND it to the decision
 *  point. Each lane file must contain the hand-off (the hook passed to the tool loop, or
 *  evaluated before the executor runs). Deleting it turns this red. */
const HANDOFF: Record<string, RegExp[]> = {
  'host/conversationToolLoop.ts': [/^\s*firewall,/m],
  'host/agentRunnerNode.ts': [/^\s*firewall,/m],
  // ADR 0889 D3 — the ad-hoc dispatch lane (routes/agents.ts + the eval runner).
  'host/liveDispatchLane.ts': [/^\s*firewall,/m],
  'features/voice/realtime/toolBridge.ts': [/\bfw\.evaluate\(/],
  'host/anonymousActor.ts': [/\bfirewall\.evaluate\(/],
  // ADR 1099 D5 — the turn loop moved here from anonymousActor.ts (anon + collab lanes).
  'host/scopedToolTurn.ts': [/^\s*firewall,/m],
};

/** file → [executor constructors, buildLaneFirewall calls, what guards it]. */
const CENSUS: Record<string, [number, number, string]> = {
  'host/conversationToolLoop.ts': [2, 1, 'chat lane — bypass only for the acting principal (D3); the second executor (issue 7221) is `executeWithAskedTurn`, reached only as the loop\'s `executeTool`, after this lane\'s firewall decided'],
  'host/agentRunnerNode.ts': [1, 1, 'run lane — always safe'],
  'host/liveDispatchLane.ts': [1, 1, 'ad-hoc live dispatch (route + eval runner, ADR 0889 D3) — always safe'],
  'features/voice/realtime/toolBridge.ts': [2, 1, 'voice — one executor is decls-only (`resolveTool`, never executes); the other is guarded'],
  'host/anonymousActor.ts': [1, 1, 'the deferred approve of a held anonymous write (re-checks deny)'],
  'host/scopedToolTurn.ts': [1, 1, 'the default-deny turn for a non-member (anonymous widget visitor, ADR 1099 collaborator) — forced safe, no approvals'],
  'host/agentToolProvider.ts': [1, 0, 'the scoped composer delegating to the base constructor — no execution of its own'],
};

describe('firewall lane census (ADR 0834 D1)', () => {
  const files = walk(SRC);

  it('buildFirewallHook( has exactly one production caller: host/laneFirewall.ts', () => {
    const callers = files.filter((f) => {
      const c = codeNaming(f, ['buildFirewallHook']);
      return count(c, /\bbuildFirewallHook\(/g) > count(c, /export function buildFirewallHook\(/g);
    }).map((f) => relative(SRC, f));
    expect(callers).toEqual(['host/laneFirewall.ts']);
  });

  it('every executor constructor is adjudicated, with its lane firewall', () => {
    const seen: Record<string, [number, number]> = {};
    for (const f of files) {
      const c = codeNaming(f, ['AgentToolProvider']); // both EXECUTOR spellings end in it
      const execs = count(c, EXECUTOR) - count(c, DEFINITION);
      if (execs > 0) seen[relative(SRC, f)] = [execs, count(c, LANE)];
    }
    const expected = Object.fromEntries(Object.entries(CENSUS).map(([k, [e, l]]) => [k, [e, l]]));
    expect(seen).toEqual(expected);
  });

  it('every lane HANDS its firewall to the decision point (not merely builds it)', () => {
    // Every census row that builds a lane firewall has a hand-off row, so a new
    // lane cannot be adjudicated above while its hand-off goes unchecked here.
    const lanes = Object.entries(CENSUS).filter(([, [, l]]) => l > 0).map(([k]) => k).sort();
    expect(Object.keys(HANDOFF).sort()).toEqual(lanes);
    for (const [file, patterns] of Object.entries(HANDOFF)) {
      const c = code(join(SRC, file));
      for (const re of patterns) expect(re.test(c), `${file} must match ${re}`).toBe(true);
    }
  });
});
