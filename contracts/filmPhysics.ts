/**
 * Closed-form physics for seekable film scenes (issue #6683).
 *
 * Live physics cannot be seeked: a simulated state depends on every earlier
 * step. Baking a simulation needs WASM and a stored transform track. This module
 * takes a third route: it only uses motions whose equations have an analytic
 * solution, so the state at any time t is computed directly. A seek to any frame
 * is exact and needs no history, no baking, no WASM and no GPU. It answers the
 * "baker" half of #6683 with no bake step at all: the "trajectory" is the formula.
 *
 * Contributed from DeckTalk (ADR-0103), where its physics scenes (bars that drop
 * and settle, logo tiles that tumble into place, confetti) render in production.
 * Shared like `filmTransitions.ts`: a pinned scene module may import nothing at
 * runtime (ADR 1208 D3a), so an adopter inlines this file when it bundles a
 * scene. It is self-contained for that reason.
 *
 * Three motions:
 *
 * 1. dropSettle — a body dropped from height h under gravity g, bouncing with
 *    restitution e. The first fall takes T0 = √(2h/g) and lands at v0 = g·T0.
 *    Rebound k leaves the floor at speed e^k·v0 and flies for 2·e^k·v0/g, so
 *    impact k+1 happens at the partial sum of a geometric series:
 *        t_{k+1} = T0 · (1 + 2·e·(1 − e^k)/(1 − e)).
 *    Within rebound k (s seconds after impact k) the height is the parabola
 *        y = e^k·v0·s − g·s²/2,  whose apex is e^{2k}·h (energy falls by e² a bounce).
 *    Infinitely many bounces would end at T0·(1 + e)/(1 − e); we stop after
 *    `maxBounces` rebounds, or as soon as a rebound's apex would be lower than
 *    `restHeight`, and the body rests EXACTLY at its target from that impact on.
 *
 * 2. tumbleToTarget — ballistic flight with spin (p = p0 + v·t + a·t²/2, angle
 *    linear in t), then a critically damped spring onto the target pose. With
 *    displacement d = p − target, d'' = −2ω·d' − ω²·d has the solution
 *        d(s) = (d0 + (w0 + ω·d0)·s)·e^{−ω·s}.
 *    It only approaches 0, so over the settle span S we subtract a cubic Hermite
 *    correction  d(S)·(3u² − 2u³) + S·d'(S)·(u³ − u²),  u = s/S, which is zero
 *    with zero slope at s = 0 (continuous with the flight) and cancels both the
 *    residual position and velocity at s = S: the pose lands exactly, at rest, at
 *    the landing time. The correction is of size e^{−ω·S} (≈ 3·10⁻⁴ at ωS = 8).
 *
 * 3. confetti — seeded particles. Paper confetti has quadratic drag; we use the
 *    linear drag with the same terminal velocity (k = g / v_terminal), which has
 *    a closed form:  x(t) = x0 + (vx0/k)·(1 − e^{−kt}),
 *        y(t) = y0 + (g/k)·t + ((vy0 − g/k)/k)·(1 − e^{−kt})   (screen y points down).
 *    A flutter term sin(f·t + φ) with a seeded frequency drives the spin wobble,
 *    a small sideways sway and the apparent width |cos(f·t + φ)| (the flake
 *    turning edge-on). Particles fade out and are culled after their life ends.
 *
 * Every export is pure: the same arguments give the same result, and random
 * values come only from a PRNG seeded with saved scene data.
 */

const finite = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const TAU = Math.PI * 2;

/** Seeded PRNG (mulberry32): the same seed always gives the same sequence in [0, 1). */
export function mulberry32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The Hermite landing correction: returns `value` minus the cubic that cancels a
 * residual `endValue` and `endSlope` at u = 1 (u = s / span), and is zero with
 * zero slope at u = 0.
 */
export function pinToRest(value: number, endValue: number, endSlope: number, u: number, span = 1): number {
  if (u <= 0) return value;
  if (u >= 1) return 0;
  const u2 = u * u, u3 = u2 * u;
  return value - endValue * (3 * u2 - 2 * u3) - endSlope * span * (u3 - u2);
}

// ── Drop and settle ──────────────────────────────────────────────────────────

export interface DropSettleOptions {
  height?: number;
  gravity?: number;
  /** 0–0.95. */
  restitution?: number;
  maxBounces?: number;
  /** A rebound whose apex would be lower than this is not made; the body rests. */
  restHeight?: number;
}
export interface DropState { y: number; v: number; bounce: number; atRest: boolean }
export interface DropSettle {
  fallTime: number;
  impactSpeed: number;
  impacts: number[];
  apexes: number[];
  restTime: number;
  bounces: number;
  at(t: number): DropState;
}

/**
 * Drop and settle with restitution. Heights are measured upwards from the rest
 * position; time in seconds from the release. Units are free (px and px/s² in a
 * renderer).
 */
export function dropSettle({ height, gravity = 9.81, restitution = 0.4, maxBounces = 4, restHeight = 0 }: DropSettleOptions = {}): DropSettle {
  const h = Math.max(0, finite(height)), g = Math.max(1e-9, finite(gravity, 9.81));
  const e = Math.min(Math.max(finite(restitution), 0), 0.95), maxK = Math.max(0, Math.floor(finite(maxBounces, 4)));
  const T0 = Math.sqrt((2 * h) / g), v0 = g * T0;
  // Rebound k is allowed while k ≤ maxBounces and its apex e^{2k}·h reaches restHeight.
  let n = 0;
  while (n < maxK && e > 0 && h * e ** (2 * (n + 1)) >= Math.max(restHeight, 1e-12)) n++;
  const impacts: number[] = [], apexes: number[] = [];
  for (let k = 0; k <= n; k++) impacts.push(T0 * (1 + (2 * e * (1 - e ** k)) / (1 - e)));
  for (let k = 1; k <= n; k++) apexes.push(h * e ** (2 * k));
  const restTime = impacts[n] as number;
  function at(time: number): DropState {
    const t = finite(time);
    if (h === 0 || t >= restTime) return { y: 0, v: 0, bounce: n + 1, atRest: true };
    if (t <= 0) return { y: h, v: 0, bounce: 0, atRest: false };
    if (t < T0) return { y: h - (g * t * t) / 2, v: -g * t, bounce: 0, atRest: false };
    // Arc k spans [impacts[k-1], impacts[k]); n ≤ maxBounces keeps this scan short.
    let k = 1;
    while (k < n && t >= (impacts[k] as number)) k++;
    const s = t - (impacts[k - 1] as number), u = e ** k * v0;
    return { y: Math.max(0, u * s - (g * s * s) / 2), v: u - g * s, bounce: k, atRest: false };
  }
  return { fallTime: T0, impactSpeed: v0, impacts, apexes, restTime, bounces: n, at };
}

// ── Spring and tumble ────────────────────────────────────────────────────────

/** Closed-form critically damped spring: displacement and velocity after s seconds. */
export function criticalSpring(d0: number, w0: number, omega: number, s: number): { d: number; w: number } {
  const ex = Math.exp(-omega * s), b = w0 + omega * d0;
  return { d: (d0 + b * s) * ex, w: (w0 - omega * b * s) * ex };
}

/** A 2D pose; `angle` in radians. */
export interface FilmPose { x: number; y: number; angle: number }
export interface TumbleOptions {
  from?: Partial<FilmPose>;
  velocity?: Partial<FilmPose>;
  to?: Partial<FilmPose>;
  /** Acts on y. */
  gravity?: number;
  flight?: number;
  settle?: number;
  omega?: number;
}
export interface TumbleState extends FilmPose { stage: 'waiting' | 'flight' | 'settle' | 'landed' }
export interface Tumble { landTime: number; flightEnd: FilmPose; at(t: number): TumbleState }

const AXES = ['x', 'y', 'angle'] as const;

/**
 * Tumble to target: ballistic flight with spin, then a critically damped spring
 * that lands exactly on `to` at `flight + settle` seconds.
 */
export function tumbleToTarget({ from, velocity = {}, to, gravity = 0, flight = 0.6, settle = 0.7, omega = 10 }: TumbleOptions = {}): Tumble {
  const p0: FilmPose = { x: finite(from?.x), y: finite(from?.y), angle: finite(from?.angle) };
  const v: FilmPose = { x: finite(velocity.x), y: finite(velocity.y), angle: finite(velocity.angle) };
  const target: FilmPose = { x: finite(to?.x), y: finite(to?.y), angle: finite(to?.angle) };
  const g = finite(gravity), tf = Math.max(0, finite(flight, 0.6)), S = Math.max(1e-6, finite(settle, 0.7)), w = Math.max(1e-6, finite(omega, 10));
  const flightAt = (t: number): FilmPose => ({ x: p0.x + v.x * t, y: p0.y + v.y * t + (g * t * t) / 2, angle: p0.angle + v.angle * t });
  const end = flightAt(tf), endV: FilmPose = { x: v.x, y: v.y + g * tf, angle: v.angle };
  // Land on the equivalent of the target angle nearest the spin, so the spring never unwinds whole turns.
  const aim: FilmPose = { ...target, angle: target.angle + TAU * Math.round((end.angle - target.angle) / TAU) };
  const axes = AXES.map(key => {
    const d0 = end[key] - aim[key], w0 = endV[key], r = criticalSpring(d0, w0, w, S);
    return { key, d0, w0, dS: r.d, wS: r.w };
  });
  const landTime = tf + S;
  function at(time: number): TumbleState {
    const t = finite(time);
    if (t <= 0) return { ...p0, stage: 'waiting' };
    if (t < tf) return { ...flightAt(t), stage: 'flight' };
    if (t >= landTime) return { ...target, stage: 'landed' };
    const s = t - tf, u = s / S, out: TumbleState = { stage: 'settle', x: 0, y: 0, angle: 0 };
    for (const a of axes) out[a.key] = aim[a.key] + pinToRest(criticalSpring(a.d0, a.w0, w, s).d, a.dS, a.wS, u, S);
    return out;
  }
  return { landTime, flightEnd: end, at };
}

// ── Confetti ─────────────────────────────────────────────────────────────────

export interface ConfettiOptions {
  seed?: number;
  /** 0–1000. */
  count?: number;
  origin?: { x: number; y: number };
  /** Degrees; −90 is straight up on screen. */
  direction?: number;
  /** Degrees around `direction`. */
  spread?: number;
  speed?: readonly [number, number];
  gravity?: number;
  terminal?: number;
  /** Seconds. */
  life?: number;
  size?: readonly [number, number];
  palette?: readonly string[];
  flutter?: readonly [number, number];
  sway?: number;
}
export interface ConfettiParticle {
  x0: number; y0: number; vx0: number; vy0: number; k: number;
  angle0: number; spin: number; flutter: number; phase: number; sway: number;
  width: number; height: number; color: string; life: number;
}
export interface ConfettiFlake {
  x: number; y: number; angle: number; widthScale: number;
  width: number; height: number; color: string; alpha: number;
}
export interface Confetti {
  particles: ConfettiParticle[];
  ballistic(p: ConfettiParticle, t: number): { x: number; y: number; vx: number; vy: number };
  at(t: number): ConfettiFlake[];
  endTime: number;
}

/**
 * Confetti burst. Positions in the caller's units (px in a renderer); angles in
 * degrees for the options, radians in the output. Returns the precomputed
 * particles and `at(t)`, the live flakes t seconds after the burst (culled after
 * their life).
 */
export function confetti({
  seed = 1, count = 120, origin = { x: 0, y: 0 }, direction = -90, spread = 70,
  speed = [600, 1100], gravity = 900, terminal = 160, life = 3, size = [8, 14], palette = ['#2f6bff'],
  flutter = [5, 11], sway = 14,
}: ConfettiOptions = {}): Confetti {
  const rand = mulberry32(finite(seed, 1) * 2654435761);
  const n = Math.max(0, Math.min(1000, Math.floor(finite(count, 120))));
  const g = Math.max(0, finite(gravity, 900)), colors = palette.length ? palette : ['#2f6bff'];
  const lerp = (r: number, [a, b]: readonly [number, number]): number => a + (b - a) * r;
  const particles: ConfettiParticle[] = [];
  for (let i = 0; i < n; i++) {
    const a = ((finite(direction, -90) + (rand() - 0.5) * finite(spread, 70)) * Math.PI) / 180, s = lerp(rand(), speed);
    const vt = Math.max(1, terminal * (0.75 + 0.5 * rand())); // lighter flakes fall slower
    const w = lerp(rand(), size);
    particles.push({
      x0: finite(origin.x), y0: finite(origin.y), vx0: Math.cos(a) * s, vy0: Math.sin(a) * s,
      k: g > 0 ? g / vt : 1 / life, angle0: rand() * TAU, spin: (rand() - 0.5) * 8,
      flutter: lerp(rand(), flutter), phase: rand() * TAU, sway: sway * (0.5 + rand()),
      width: w, height: w * (0.45 + 0.3 * rand()), color: colors[i % colors.length] as string, life: life * (0.8 + 0.2 * rand()),
    });
  }
  /** Position and velocity of one particle by the closed form (no flutter). */
  const ballistic = (p: ConfettiParticle, t: number): { x: number; y: number; vx: number; vy: number } => {
    const ex = Math.exp(-p.k * t), gk = g / p.k;
    return { x: p.x0 + (p.vx0 / p.k) * (1 - ex), y: p.y0 + gk * t + ((p.vy0 - gk) / p.k) * (1 - ex), vx: p.vx0 * ex, vy: gk + (p.vy0 - gk) * ex };
  };
  function at(time: number): ConfettiFlake[] {
    const t = finite(time);
    if (t < 0) return [];
    const out: ConfettiFlake[] = [];
    for (const p of particles) {
      if (t >= p.life) continue;
      const b = ballistic(p, t), f = p.flutter * t + p.phase;
      const fade = t < p.life * 0.75 ? 1 : 1 - (t - p.life * 0.75) / (p.life * 0.25);
      const grow = Math.min(1, t / 0.08); // flakes unfold from the burst point
      out.push({
        x: b.x + p.sway * Math.sin(f) * Math.min(1, t), y: b.y,
        angle: p.angle0 + p.spin * t + 0.6 * Math.sin(f), widthScale: Math.max(0.12, Math.abs(Math.cos(f))),
        width: p.width * grow, height: p.height * grow, color: p.color, alpha: Math.max(0, Math.min(1, fade)),
      });
    }
    return out;
  }
  return { particles, ballistic, at, endTime: particles.reduce((m, p) => Math.max(m, p.life), 0) };
}
