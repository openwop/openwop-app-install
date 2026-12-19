// Issue #6683 — closed-form physics for seekable scenes (contracts/filmPhysics.ts).
// Ported with the module from DeckTalk's decktalk/motion/physics.test.mjs. Each
// closed form is checked against a fine-step numerical integration of the same
// equation, so a wrong formula cannot pass by agreeing with itself.
import { describe, expect, it } from 'vitest';
import { confetti, criticalSpring, dropSettle, mulberry32, pinToRest, tumbleToTarget } from '../../../../../contracts/filmPhysics.js';

/** Fine-step integration of the bouncing body: gravity, exact floor crossing, v ← −e·v, rest after n rebounds. */
function simulateDrop(
  { height, gravity, restitution }: { height: number; gravity: number; restitution: number },
  rebounds: number,
  until: number,
  dt = 1e-5,
): Array<[number, number]> {
  let y = height, v = 0, t = 0, hits = 0;
  const samples: Array<[number, number]> = [];
  while (t < until) {
    const ny = y + v * dt - (gravity * dt * dt) / 2, nv = v - gravity * dt;
    if (ny < 0 && hits <= rebounds) {
      // Locate the crossing inside the step and reflect there.
      const tc = (v + Math.sqrt(v * v + 2 * gravity * y)) / gravity, vc = v - gravity * tc;
      hits++;
      if (hits > rebounds) { y = 0; v = 0; } else { const r = dt - tc, u = -restitution * vc; y = u * r - (gravity * r * r) / 2; v = u - gravity * r; }
    } else if (hits > rebounds) { y = 0; v = 0; } else { y = ny; v = nv; }
    t += dt;
    samples.push([t, y]);
  }
  return samples;
}

describe('filmPhysics (#6683)', () => {
  it('dropSettle: impacts follow the geometric series and the body rests exactly', () => {
    const d = dropSettle({ height: 2, gravity: 9.81, restitution: 0.5, maxBounces: 4 });
    const T0 = Math.sqrt(4 / 9.81);
    expect(d.bounces).toBe(4);
    expect(Math.abs((d.impacts[0] ?? NaN) - T0)).toBeLessThan(1e-12);
    for (let k = 1; k < d.impacts.length; k++) {
      expect(Math.abs((d.impacts[k] ?? NaN) - (d.impacts[k - 1] ?? NaN) - 2 * 0.5 ** k * T0)).toBeLessThan(1e-12);
    }
    expect(d.restTime, 'truncated before the infinite-series limit').toBeLessThan((T0 * (1 + 0.5)) / (1 - 0.5));
    expect(d.at(d.restTime)).toEqual({ y: 0, v: 0, bounce: 5, atRest: true });
    expect(d.at(99).y).toBe(0);
    expect(d.at(-1).y).toBe(2);
    for (let i = 0; i <= 1000; i++) {
      const s = d.at((i / 1000) * d.restTime * 1.1);
      expect(s.y >= 0 && s.y <= 2, 'never below the floor or above the release').toBe(true);
    }
  });

  it('dropSettle: energy decreases at every bounce', () => {
    const g = 9.81, d = dropSettle({ height: 3, gravity: g, restitution: 0.6, maxBounces: 6 });
    let last = g * 3;
    for (let k = 0; k < d.impacts.length - 1; k++) {
      const s = d.at((d.impacts[k] ?? NaN) + 1e-9), energy = 0.5 * s.v * s.v + g * s.y;
      expect(energy, `bounce ${k + 1}`).toBeLessThan(last);
      last = energy;
      expect(Math.abs((d.apexes[k] ?? NaN) - 3 * 0.36 ** (k + 1))).toBeLessThan(1e-12);
    }
  });

  it('dropSettle: restHeight cuts off tiny rebounds', () => {
    const d = dropSettle({ height: 100, gravity: 1000, restitution: 0.5, maxBounces: 20, restHeight: 1.5 });
    expect(d.bounces).toBe(3); // apexes 25, 6.25, 1.5625, then 0.39 < 1.5
  });

  it('dropSettle: the closed form equals a fine-step numerical integration', () => {
    const spec = { height: 1.5, gravity: 9.81, restitution: 0.45 }, d = dropSettle({ ...spec, maxBounces: 3 });
    const sim = simulateDrop(spec, 3, d.restTime + 0.2);
    let worst = 0;
    for (let i = 0; i < sim.length; i += 97) {
      const [t, y] = sim[i] as [number, number];
      worst = Math.max(worst, Math.abs(y - d.at(t).y));
    }
    expect(worst, `max error ${worst}`).toBeLessThan(1e-3);
  });

  it('criticalSpring equals RK4 integration of d″ = −2ωd′ − ω²d', () => {
    const w = 9, dt = 1e-4;
    let d = 40, v = -300;
    const acc = (x: number, u: number): number => -2 * w * u - w * w * x;
    for (let i = 1; i <= 7000; i++) {
      const k1x = v, k1v = acc(d, v), k2x = v + (dt / 2) * k1v, k2v = acc(d + (dt / 2) * k1x, v + (dt / 2) * k1v);
      const k3x = v + (dt / 2) * k2v, k3v = acc(d + (dt / 2) * k2x, v + (dt / 2) * k2v), k4x = v + dt * k3v, k4v = acc(d + dt * k3x, v + dt * k3v);
      d += (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x);
      v += (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v);
      if (i % 500 === 0) {
        const c = criticalSpring(40, -300, w, i * dt);
        expect(Math.abs(c.d - d) < 1e-6 && Math.abs(c.w - v) < 1e-4, `t=${i * dt}`).toBe(true);
      }
    }
  });

  it('tumbleToTarget: ballistic flight, continuous hand-off, exact landing', () => {
    const to = { x: 640, y: 300, angle: 0 };
    const m = tumbleToTarget({ from: { x: 100, y: -200, angle: 2 }, velocity: { x: 700, y: 50, angle: 7 }, to, gravity: 1100, flight: 0.6, settle: 0.65, omega: 9 });
    const mid = m.at(0.3);
    expect(Math.abs(mid.x - (100 + 700 * 0.3))).toBeLessThan(1e-9);
    expect(Math.abs(mid.y - (-200 + 50 * 0.3 + 550 * 0.09))).toBeLessThan(1e-9);
    expect(Math.abs(mid.angle - (2 + 2.1))).toBeLessThan(1e-9);
    const a = m.at(0.6 - 1e-7), b = m.at(0.6 + 1e-7);
    expect(Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.y - b.y) < 1e-3, 'no jump between flight and spring').toBe(true);
    expect(Math.abs(a.angle - b.angle), 'the spin hands over continuously (target angle taken modulo a turn)').toBeLessThan(1e-3);
    expect(m.at(m.landTime)).toEqual({ ...to, stage: 'landed' });
    expect(m.at(m.landTime + 3)).toEqual({ ...to, stage: 'landed' });
    const before = m.at(m.landTime - 1e-6);
    expect(Math.abs(before.x - 640) < 1e-6 && Math.abs(before.y - 300) < 1e-6, 'arrives at rest: no snap at the landing time').toBe(true);
  });

  it('tumbleToTarget: the landing correction is tiny next to the pure spring', () => {
    const m = tumbleToTarget({ from: { x: 0, y: 0 }, velocity: { x: 0, y: 0 }, to: { x: 100, y: 0 }, flight: 0, settle: 1, omega: 8 });
    // The Hermite correction is bounded by |d(S)| + S·|d′(S)|·4/27, both of order e^{−ωS}.
    const end = criticalSpring(-100, 0, 8, 1), bound = Math.abs(end.d) + (Math.abs(end.w) * 4) / 27 + 1e-12;
    expect(bound, 'under a pixel for a 100 px throw').toBeLessThan(1);
    for (let i = 1; i < 10; i++) {
      const s = i / 10, spring = 100 + criticalSpring(-100, 0, 8, s).d;
      expect(Math.abs(m.at(s).x - spring), `s=${s}`).toBeLessThanOrEqual(bound);
    }
    expect(pinToRest(5, 1, 1, 1)).toBe(0);
    expect(pinToRest(5, 1, 1, 0)).toBe(5);
  });

  it('confetti: seeded, closed-form linear drag matches integration, culled after life', () => {
    const spec = { seed: 3, count: 40, origin: { x: 640, y: 600 }, gravity: 900, terminal: 150, life: 3, palette: ['#ff0000', '#00ff00'] };
    const a = confetti(spec), b = confetti(spec);
    expect(a.at(1.234)).toEqual(b.at(1.234));
    expect(confetti({ ...spec, seed: 4 }).at(1)).not.toEqual(a.at(1));
    const p = a.particles[0];
    if (!p) throw new Error('no particles');
    let x = p.x0, y = p.y0, vx = p.vx0, vy = p.vy0;
    const dt = 1e-4;
    for (let i = 1; i <= 20000; i++) {
      // Midpoint integration of v′ = (0, g) − k·v.
      const mvx = vx - (dt / 2) * p.k * vx, mvy = vy + (dt / 2) * (900 - p.k * vy);
      x += dt * mvx; y += dt * mvy; vx -= dt * p.k * mvx; vy += dt * (900 - p.k * mvy);
      if (i % 2000 === 0) {
        const c = a.ballistic(p, i * dt);
        expect(Math.abs(c.x - x) < 1e-3 && Math.abs(c.y - y) < 1e-3, `t=${i * dt}`).toBe(true);
      }
    }
    expect(Math.abs(a.ballistic(p, 30).vy - 900 / p.k), 'reaches terminal velocity g/k').toBeLessThan(1e-6);
    expect(a.at(-0.1)).toHaveLength(0);
    expect(a.at(a.endTime)).toHaveLength(0);
    const live = a.at(0.5);
    expect(live).toHaveLength(40);
    expect(live.every(f => f.widthScale > 0 && f.widthScale <= 1 && f.alpha === 1)).toBe(true);
  });

  it('is total over junk options: no NaN, no throw', () => {
    const junk = NaN as unknown as number;
    const d = dropSettle({ height: junk, gravity: junk, restitution: junk, maxBounces: junk });
    expect(d.at(junk)).toEqual({ y: 0, v: 0, bounce: 1, atRest: true });
    const m = tumbleToTarget({ flight: junk, settle: junk, omega: junk });
    for (const t of [junk, -1, 0.3, 5]) {
      const s = m.at(t);
      expect([s.x, s.y, s.angle].every(Number.isFinite)).toBe(true);
    }
    expect(confetti({ count: junk }).particles).toHaveLength(120);
    expect(confetti({ count: 5000 }).particles).toHaveLength(1000);
    expect(confetti({ palette: [] }).particles.every(q => q.color === '#2f6bff')).toBe(true);
  });

  it('mulberry32 is seeded and reproducible', () => {
    const a = mulberry32(42), b = mulberry32(42), c = mulberry32(43);
    const sa = [a(), a(), a()], sb = [b(), b(), b()];
    expect(sa).toEqual(sb);
    expect(c()).not.toBe(sa[0]);
    expect(sa.every(v => v >= 0 && v < 1)).toBe(true);
  });
});
