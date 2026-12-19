// Issue #6680 — the shared film motion curves (contracts/filmMotion.ts).
import { describe, expect, it } from 'vitest';
import * as M from '../../../../../contracts/filmMotion.js';

const SAMPLES = Array.from({ length: 201 }, (_, i) => i / 200);

describe('film motion curves', () => {
  it('every catalog easing starts at exactly 0, ends at exactly 1 and is pure and finite', () => {
    expect(M.FILM_EASING_NAMES.length).toBeGreaterThan(0);
    for (const name of M.FILM_EASING_NAMES) {
      expect(M.ease(name, 0), name).toBe(0);
      expect(M.ease(name, 1), name).toBe(1);
      expect(M.ease(name, -3), name).toBe(0);
      expect(M.ease(name, 9), name).toBe(1);
      expect(M.ease(name, Number.NaN), name).toBe(0);
      for (const t of SAMPLES) {
        const v = M.ease(name, t);
        expect(Number.isFinite(v), `${name}@${t}`).toBe(true);
        expect(M.ease(name, t), `${name}@${t}`).toBe(v);
      }
    }
  });

  it('rejects an unknown easing name and validates names', () => {
    expect(() => M.ease('wobble', 0.5)).toThrow(/Unknown easing/);
    expect(M.isFilmEasingName('spring')).toBe(true);
    expect(M.isFilmEasingName('toString')).toBe(false);
    expect(M.isFilmEasingName(3)).toBe(false);
  });

  it('ported Manim and Penner curves match reference values', () => {
    expect(M.smooth(0.5)).toBeCloseTo(0.5, 12);
    expect(M.smoothstep(0.25)).toBeCloseTo(0.15625, 12);
    expect(M.smootherstep(0.5)).toBeCloseTo(0.5, 12);
    expect(M.runningStart(0.2)).toBeLessThan(0);
    expect(M.easeOutBack(0.6)).toBeGreaterThan(1);
    expect(M.thereAndBack(0.5)).toBe(1);
    expect(M.thereAndBack(1)).toBe(0);
    expect(M.thereAndBackWithPause(0.5)).toBe(1);
    expect(M.squish(M.linear, 0.25, 0.75)(0.5)).toBe(0.5);
    expect(M.easeOutBounce(0.5)).toBeCloseTo(0.765625, 12);
    expect(M.easeInOutCubic(0.5)).toBeCloseTo(0.5, 12);
    expect(M.exponentialDecayWith(0.5)(0.5)).toBeCloseTo(1 - Math.exp(-1), 12);
    expect(M.smoothWith(4)(0.5)).toBeCloseTo(0.5, 12);
  });

  it('spring rebounds but lands exactly on its mark', () => {
    const values = SAMPLES.map((t) => M.spring(t));
    expect(Math.max(...values)).toBeGreaterThan(1);
    expect(values.at(-1)).toBe(1);
    expect(Math.abs((values.at(-2) ?? 0) - 1)).toBeLessThan(0.02);
  });

  it('lagged items start in order and all finish together at t = 1', () => {
    const at = (t: number) => [0, 1, 2, 3].map((i) => M.lagged(t, i, 4, 0.3, 'linear'));
    expect(at(0)).toEqual([0, 0, 0, 0]);
    expect(at(1)).toEqual([1, 1, 1, 1]);
    const [m0 = 0, m1 = 0, m2 = 0, m3 = 0] = at(0.4);
    expect(m0).toBeGreaterThan(m1);
    expect(m1).toBeGreaterThan(m2);
    expect(m2).toBeGreaterThanOrEqual(m3);
    expect(M.sequenceTimings([1, 2, 1], 0.5)).toEqual([{ start: 0, end: 1 }, { start: 0.5, end: 2.5 }, { start: 1.5, end: 2.5 }]);
    expect(() => M.sequenceTimings([1, -1])).toThrow(/non-negative/);
    expect(M.writeLagRatio(40)).toBe(0.1);
    expect(M.writeLagRatio(3)).toBe(0.2);
  });

  it('monotone keyframes never overshoot between keys', () => {
    const f = M.monotone([[0, 0], [1, 10], [2, 10], [3, 0]]);
    for (const s of SAMPLES) {
      const v = f(s * 3);
      expect(v).toBeGreaterThanOrEqual(-1e-9);
      expect(v).toBeLessThanOrEqual(10 + 1e-9);
    }
    expect(f(1)).toBe(10);
    expect(() => M.monotone([[1, 0], [1, 1]])).toThrow(/increase/);
    expect(() => M.monotone([])).toThrow(/at least one/);
    expect(M.monotone([[0, 7]])(5)).toBe(7);
    expect(M.track([[0, [0, 0]], [1, [2, 4]]])(1)).toEqual([2, 4]);
  });

  it('mulberry32 is seeded and repeatable, in [0, 1)', () => {
    const a = M.mulberry32(42), b = M.mulberry32(42);
    for (let i = 0; i < 50; i++) {
      const v = a();
      expect(v).toBe(b());
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
