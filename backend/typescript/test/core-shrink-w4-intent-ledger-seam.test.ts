/**
 * Core-shrink Wave 4 (ADR 1241 P5, U13), commit 1 of the intent-ledger split: the
 * store and the enforcement that reads it are HOST, so a saved mission restricts
 * tools in a build that leaves out the intent-ledger feature.
 *
 * The product half (routes, agent tools, UI) is what leaves core. A tenant whose
 * workspace runs a build without it, or that turns it off, must not get back every
 * tool a mission it approved earlier withheld. That is the security property this
 * file pins, in a process where the feature never booted:
 *
 *  1. BUILD SCOPE: no backend module outside the feature's own directory (and the
 *     generated registry) imports `features/intent-ledger/`, so the store, the gate,
 *     the eraser and the conversation cascade all exist without it.
 *  2. ENFORCEMENT PARITY: with the feature unregistered (its agent tools are absent,
 *     the witness that its boot never ran), an APPROVED ledger narrows the gate to
 *     its `allowed` minus `forbidden`, puts `requireApproval` behind approval, an
 *     EXPIRED ledger leaves the agent nothing to act with ("talk, don't act"), and a
 *     draft or rejected one narrows nothing.
 *  3. ERASURE PARITY: the host boot list alone registers the ledger's eraser, so a
 *     DSAR redacts the approver and revoker on this tenant's rows and no other's.
 *  4. DELETE PARITY: the host conversation cascade point-deletes the ledger.
 *
 * Sabotage-witnessed (review-lane `local/witness`): drop the expired branch from
 * `host/conversationToolScope.ts` → the EXPIRED case reds; drop
 * `registerIntentLedgerErasure()` from `host/hostSubjectErasers.ts` → the erasure
 * case reds (and `adr0464-host-subject-erasure` counts 44).
 *
 * unique-kill: backend/typescript/src/host/conversationToolScope.ts — an approved ledger stops narrowing tools when the feature never booted
 */
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { eraseSubject, __resetSubjectErasers, __resetSubjectKeyResolvers, registeredSubjectEraserIds } from '../src/host/subjectErasure.js';
import { ERASED } from '../src/host/subjectErasureRedaction.js';
import { registerHostSubjectErasers } from '../src/host/hostSubjectErasers.js';
import { resolveConversationToolGate } from '../src/host/conversationToolScope.js';
import { deleteConversationCompletely } from '../src/host/conversationCascade.js';
import { builtinAgentTool } from '../src/host/agentToolProvider.js';
import { getLedger, newLedgerId, saveLedger } from '../src/host/intentLedger/store.js';
import type { IntentLedger, IntentLedgerStatus } from '../src/host/intentLedger/types.js';
import { firstPartySources } from './helpers/forkAware.js';

const SRC = join(import.meta.dirname, '../src');
const FEATURE_DIR = join(SRC, 'features/intent-ledger');
const T = 'tenant-w4b';
const T2 = 'tenant-w4b-other';
const CEILING = ['tool.read', 'tool.write', 'tool.send', 'tool.delete'];

/** U1 importer scan: the shared first-party walk (skips generated *.distribution.ts(x) and a fork's src/adopter). */
const sources = (dir: string): string[] => firstPartySources(dir, { file: (n) => /\.(ts|mts|mjs)$/.test(n) && !/\.d\.ts$/.test(n), skipDirs: [] });

/** Relative specifiers of `src` (static and dynamic), resolved against `file`. */
function resolvedImports(file: string, src: string): string[] {
  return [...src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => resolve(dirname(file), m[1]!));
}

let storage: Storage;
let n = 0;

beforeEach(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-w4b-')) });
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});

async function ledger(tenantId: string, status: IntentLedgerStatus, extra: Partial<IntentLedger> = {}): Promise<IntentLedger> {
  const now = new Date().toISOString();
  return saveLedger({
    ledgerId: newLedgerId(), tenantId, conversationId: `conv-${n++}`, goal: 'Tidy the backlog',
    allowed: ['tool.read', 'tool.write', 'tool.send'], forbidden: ['tool.write'], requireApproval: ['tool.send'],
    successCriteria: ['backlog under 10'], status, proposedBy: 'user', createdAt: now, updatedAt: now,
    ...(status === 'approved' || status === 'expired' ? { approvedBy: 'alice', approvedAt: now } : {}),
    ...extra,
  });
}

const gate = (l: IntentLedger) => resolveConversationToolGate({ tenantId: l.tenantId, conversationKey: l.conversationId, ceiling: CEILING, approvals: [] });

describe('core-shrink W4 intent-ledger seam: build scope', () => {
  it('no backend module outside the feature (and the registry) imports features/intent-ledger', () => {
    const files = sources(SRC);
    expect(files.length, 'non-vacuity: the scan read the backend tree').toBeGreaterThan(1000);
    const registry = join(SRC, 'features/index.ts');
    const importers = files
      .filter((p) => !p.startsWith(FEATURE_DIR + '/') && p !== registry && !p.includes('/generated/'))
      .filter((p) => resolvedImports(p, readFileSync(p, 'utf8')).some((t) => t.startsWith(FEATURE_DIR + '/')))
      .map((p) => relative(SRC, p));
    expect(importers, 'a host import of the feature would pin it into every build').toEqual([]);
    // The four host halves this file exercises are where the split put them.
    for (const f of ['host/intentLedger/store.ts', 'host/intentLedger/projection.ts', 'host/intentLedger/types.ts', 'host/conversationToolScope.ts']) {
      expect(statSync(join(SRC, f)).isFile(), f).toBe(true);
    }
    expect(readdirSync(FEATURE_DIR)).not.toContain('ledgerStore.ts');
    expect(readdirSync(FEATURE_DIR)).not.toContain('ledgerProjection.ts');
  });
});

describe('core-shrink W4 intent-ledger seam: enforcement with the feature absent', () => {
  it('the feature never booted in this process (its agent tools are unregistered)', () => {
    expect(builtinAgentTool('openwop:intent-ledger.get')).toBeUndefined();
    expect(builtinAgentTool('openwop:intent-ledger.draft-contract')).toBeUndefined();
  });

  it('an APPROVED ledger narrows the gate: allowed minus forbidden, requireApproval held', async () => {
    const l = await ledger(T, 'approved');
    const g = await gate(l);
    expect(g.scope, 'an approved mission narrows the tool set').toBeDefined();
    expect([...g.scope!.enabled].sort()).toEqual(['tool.read', 'tool.send']);
    expect(g.scope!.enabled).not.toContain('tool.write'); // forbidden
    expect(g.scope!.enabled).not.toContain('tool.delete'); // never allowed
    expect(g.scope!.requireApproval).toContain('tool.send');
  });

  it('an EXPIRED ledger leaves nothing to act with ("talk, don\'t act")', async () => {
    const l = await ledger(T, 'expired');
    const g = await gate(l);
    expect(g.scope, 'an expired mission still narrows').toBeDefined();
    expect(g.scope!.enabled).toEqual([]);
  });

  it('an approved ledger whose TTL has run out is out of mandate on a runless lane', async () => {
    const long = new Date(Date.now() - 60_000).toISOString();
    const l = await ledger(T, 'approved', { expiresAtRelMs: 1_000, approvedAt: long, createdAt: long });
    expect((await gate(l)).scope!.enabled).toEqual([]);
  });

  it('a draft or rejected ledger narrows nothing (positive control)', async () => {
    expect((await gate(await ledger(T, 'draft'))).scope).toBeUndefined();
    expect((await gate(await ledger(T, 'rejected'))).scope).toBeUndefined();
  });
});

describe('core-shrink W4 intent-ledger seam: erasure and delete with the feature absent', () => {
  beforeEach(() => {
    __resetSubjectErasers();
    __resetSubjectKeyResolvers();
    registerHostSubjectErasers();
  });

  it('the host boot list alone registers the ledger eraser; a DSAR redacts this tenant only', async () => {
    expect(registeredSubjectEraserIds()).toContain('eraseIntentLedgerSubject');
    const mine = await ledger(T, 'approved', { approvedBy: 'alice', rejectedBy: undefined });
    const other = await ledger(T2, 'approved', { approvedBy: 'alice' });
    const res = await eraseSubject(T, 'user:alice');
    expect(res.failed).toBe(0);
    const after = await getLedger(T, mine.conversationId);
    expect(after?.approvedBy).toBe(ERASED);
    expect(after?.status, 'redacted, not deleted: the mission keeps governing').toBe('approved');
    expect((await getLedger(T2, other.conversationId))?.approvedBy, 'another tenant is untouched').toBe('alice');
  });

  it('the host conversation cascade point-deletes the ledger; a bystander survives', async () => {
    const doomed = await ledger(T, 'approved');
    const keeper = await ledger(T, 'approved');
    await deleteConversationCompletely(storage, T, doomed.conversationId);
    expect(await getLedger(T, doomed.conversationId)).toBeNull();
    expect(await getLedger(T, keeper.conversationId)).not.toBeNull();
  });
});
