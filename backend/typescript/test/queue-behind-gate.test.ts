/**
 * ADR 0863 D8 — which backend vitest runs wait for a running gate's claim.
 * Only a FULL run outside a gate waits; everything an iterating session does
 * (a file, a `-t` pattern, watch mode) starts at once.
 *
 * Every branch is pinned by its exact reason string. Sabotage-witnessed
 * (/grade-tests 8f wave 1): the in-gate env check (8fw1g3-qbg-ci), the
 * unknown-field fallback (qbg-known), watch mode (qbg-watch) and the `-t` check
 * (qbg-tpattern). The file-filter branch is deliberately NOT probed: breaking it
 * would make the probe run itself wait on a live gate.
 */
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import { heavySkipReason, skipReason } from './setup/queueBehindGate.js';

const full = { env: {}, filenamePattern: [], testNamePattern: undefined, watch: false, scriptExists: true };

describe('queueBehindGate — who waits', () => {
  it('a full run outside a gate waits (the only case that does)', () => {
    expect(skipReason(full)).toBeNull();
    expect(skipReason({ ...full, filenamePattern: undefined })).toBeNull();
  });

  it.each([
    ['a file filter', { filenamePattern: ['test/foo.test.ts'] }, 'targeted run (file filter)'],
    ['a -t pattern', { testNamePattern: /teardown/ }, 'targeted run (-t)'],
    ['watch mode', { watch: true }, 'watch mode'],
    ['the gate itself', { env: { OPENWOP_CI_PREFLIGHT_DONE: '1' } }, 'inside a gate'],
    ['the opt-out', { env: { OPENWOP_VITEST_NO_WAIT: '1' } }, 'OPENWOP_VITEST_NO_WAIT=1'],
    ['hosted CI', { env: { CI: 'true' } }, 'CI'],
    ['a checkout without the script', { scriptExists: false }, 'no scripts/preflight-suite.sh'],
    ['a vitest without the internal field', { filenamePatternKnown: false }, 'this vitest has no filenamePattern field (cannot tell a targeted run)'],
  ])('%s does not wait', (_label, over, reason) => {
    expect(skipReason({ ...full, ...over })).toBe(reason);
  });
});

// ADR 1166 D2 — a waiting full run also takes the machine-wide heavy slot, except
// where there is no slot to take or this run is already inside the holder.
describe('queueBehindGate — who takes the heavy slot', () => {
  it('a full run with the script and no holder takes it', () => {
    expect(heavySkipReason({}, true)).toBeNull();
  });
  it.each([
    ['the opt-out', { OPENWOP_HEAVY_SLOT: 'off' }, true, 'OPENWOP_HEAVY_SLOT=off'],
    ['a run under a holder', { OPENWOP_HEAVY_HELD: '4242' }, true, 'already inside the heavy slot'],
    ['a checkout without heavy.sh', {}, false, 'no scripts/heavy.sh'],
  ])('%s does not', (_label, env, exists, reason) => {
    expect(heavySkipReason(env, exists)).toBe(reason);
  });
});

// The setup reads vitest's INTERNAL `filenamePattern`. This goes red on the
// upgrade that drops or renames it, instead of the setup silently losing the
// ability to tell a targeted run from a full one.
describe('queueBehindGate — the vitest field it depends on', () => {
  it('a Vitest instance still declares filenamePattern', async () => {
    const v = await createVitest('test', { config: false, watch: false, include: ['no-such-file.never'] });
    try {
      expect('filenamePattern' in v).toBe(true);
    } finally {
      await v.close();
    }
  }, 60_000);
});
