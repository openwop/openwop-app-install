/**
 * ADR 1200 SEC-8: the ARCHITECTURE.md host adapter slot table is generated
 * from `createHostAdapterSuite` and must match it.
 *
 * The hand-kept table drifted in six rows before (ARCHITECTURE.md
 * "CORRECTED 2026-11-26"). The generator reads the slot set, each slot's
 * factory value and its reader count from the code; only the one-line
 * description is hand-written, and a slot with no reader must say why it is
 * kept. Fix a red here with `node scripts/gen-host-slot-table.mjs --write`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  ARCHITECTURE_PATH,
  collectHostSlots,
  extractBlock,
  renderHostSlotTable,
  slotReadsIn,
} from '../scripts/gen-host-slot-table.mjs';
import { createHostAdapterSuite } from '../src/host/index.js';
import { openStorage } from '../src/storage/index.js';

describe('host adapter slot table (ADR 1200 SEC-8)', () => {
  const { rows, errors } = collectHostSlots();

  it('every slot has a note, and every slot with no reader says why it is kept', () => {
    expect(errors).toEqual([]);
  });

  it('reads the same slots the factory returns at runtime', async () => {
    const storage = await openStorage('memory://');
    try {
      const suite = createHostAdapterSuite({ storage });
      expect(rows.map((r) => r.slot).sort()).toEqual(Object.keys(suite).sort());
    } finally {
      await storage.close();
    }
  });

  it('ARCHITECTURE.md carries the generated table unchanged', () => {
    const doc = readFileSync(ARCHITECTURE_PATH, 'utf8');
    expect(extractBlock(doc)).toBe(renderHostSlotTable(rows));
  });

  describe('counts every way a slot can be read', () => {
    const slots = ['auditSink', 'identityResolver'];
    it('a property access', () => {
      expect([...slotReadsIn('suite.auditSink.record({ action: "x" });', slots)]).toEqual(['auditSink']);
    });
    it('a destructuring binding, plain or renamed', () => {
      expect([...slotReadsIn('const { auditSink } = suite;', slots)]).toEqual(['auditSink']);
      expect([...slotReadsIn('const { identityResolver: ir } = suite;', slots)]).toEqual(['identityResolver']);
      expect([...slotReadsIn("function f({ 'auditSink': a }: S) { return a; }", slots)]).toEqual(['auditSink']);
    });
    it('a string-keyed element access', () => {
      expect([...slotReadsIn("suite['auditSink'].record(x);", slots)]).toEqual(['auditSink']);
      expect([...slotReadsIn('suite[`identityResolver`];', slots)]).toEqual(['identityResolver']);
    });
    it('not a bare mention in a string, comment or unrelated binding', () => {
      expect([...slotReadsIn("// auditSink\nlog.info('auditSink'); const auditSink = 1; const { other: auditSinkAlias } = s;", slots)]).toEqual([]);
    });
  });
});
