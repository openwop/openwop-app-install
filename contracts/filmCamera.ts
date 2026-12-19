/** Film camera moves inside a scene (issue #6682): pure functions of progress p ∈ [0, 1].
 *
 * Scope. These are helpers for an adopter's scene RENDERER, which moves its own
 * drawing within one scene. They are not a FilmSpec field and not a second way to
 * move BETWEEN scenes: that is ADR 1209 D6's `openwop.camera@1` transition on the
 * ADR 1208 seam, and this module does not change it.
 *
 * A camera transform is { x, y, scale, rotate } applied to the frame ABOUT ITS
 * CENTRE: a frame point u (fractions of the frame) appears on screen at
 *     C + scale · R(rotate) · (u − C) + (x, y),   C = (0.5, 0.5).
 * x and y are fractions of the frame width and height; rotate is in radians. A
 * move may carry a full 2×2 `matrix` (column-major a, b, c, d) instead.
 * `toCanvasMatrix` turns a transform into ctx.setTransform arguments.
 *
 * Every move has an exact start pose at p = 0 and an exact end pose at p = 1, so a
 * seeked scene draws the same frame in the stage, the preview and a frame capture.
 * Reduced motion: callers draw the end framing, `move(1, opts)`, and never animate.
 * Adopter scene modules import nothing at runtime (ADR 1208 D3a), so adopters
 * inline this module, with ./filmMotion.ts, when they bundle their renderers.
 *
 * Vocabulary follows common film grammar; the maths and code were written for
 * DeckTalk (ADR-0102 and ADR-0106), which keeps a parity copy until it adopts this.
 */
import { ease, easeInOutQuint } from './filmMotion.js';

export interface FilmCameraTransform {
  x: number; y: number; scale: number; rotate: number;
  /** Full 2×2 linear part, column-major (a, b, c, d); overrides scale and rotate. */
  matrix?: readonly [number, number, number, number];
}
/** A rectangle in fractions of the frame. */
export interface FilmRect { x: number; y: number; width: number; height: number }
export interface FilmPoint { x: number; y: number }
export type FilmCameraIntensity = 'subtle' | 'standard';

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const finite = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const unit = (p: number) => clamp(finite(p), 0, 1);
export const IDENTITY: Readonly<FilmCameraTransform> = Object.freeze({ x: 0, y: 0, scale: 1, rotate: 0 });
const DEFAULT_FOCUS: Readonly<FilmRect> = Object.freeze({ x: 0.35, y: 0.3, width: 0.3, height: 0.3 });
const INTENSITY: Record<FilmCameraIntensity, number> = { subtle: 0.45, standard: 1 };
const intensityOf = (i: unknown) => (i === 'subtle' ? INTENSITY.subtle : INTENSITY.standard);
const rectOf = (focus: Partial<FilmRect> | undefined): FilmRect => ({ ...DEFAULT_FOCUS, ...(focus ?? {}) });
const zeroed = (t: FilmCameraTransform): FilmCameraTransform => ({ x: t.x === 0 ? 0 : t.x, y: t.y === 0 ? 0 : t.y, scale: t.scale, rotate: t.rotate });

/** Hermite correction that pins a curve to rest: subtracts the end value and end
 * slope so the result is exactly 0 with zero slope at u = 1. */
function pinToRest(value: number, endValue: number, endSlope: number, u: number, span = 1): number {
  if (u <= 0) return value;
  if (u >= 1) return 0;
  const u2 = u * u, u3 = u2 * u;
  return value - endValue * (3 * u2 - 2 * u3) - endSlope * span * (u3 - u2);
}

/** An underdamped settle from 0 to exactly 1 on t ∈ [0, 1]. The step response
 * f(t) = 1 − e^{−ζωt}(cos ω_d t + ζω/ω_d · sin ω_d t) has overshoot
 * exp(−πζ/√(1−ζ²)); ζ is solved from the requested overshoot and ω chosen so the
 * envelope is `tail` at t = 1. A Hermite correction then cancels the residual so
 * f(1) = 1 and f'(1) = 0 exactly. */
export function dampedSettle(t: number, { overshoot = 0.1, tail = 1e-3 }: { overshoot?: number; tail?: number } = {}): number {
  t = unit(t); if (t === 0 || t === 1) return t;
  const os = clamp(finite(overshoot, 0.1), 1e-4, 0.6), L = Math.log(os);
  const zeta = -L / Math.sqrt(Math.PI ** 2 + L * L), sigma = -Math.log(clamp(finite(tail, 1e-3), 1e-9, 0.1));
  const omega = sigma / zeta, wd = omega * Math.sqrt(1 - zeta * zeta), r = sigma / wd;
  const f = (s: number) => 1 - Math.exp(-sigma * s) * (Math.cos(wd * s) + r * Math.sin(wd * s));
  const df = (s: number) => Math.exp(-sigma * s) * (sigma * sigma / wd + wd) * Math.sin(wd * s);
  return 1 + pinToRest(f(t) - 1, f(1) - 1, df(1), t, 1);
}

/** Frames `focus` at zoom k ∈ [0, 1+] of the way to the fit scale. */
function frameFocus(k: number, kCentre: number, f: FilmRect, fill: number, maxScale: number, intensity: unknown): FilmCameraTransform {
  const fit = Math.min(fill / Math.max(f.width, 1e-3), fill / Math.max(f.height, 1e-3), maxScale);
  const target = 1 + (Math.max(1, fit) - 1) * intensityOf(intensity);
  const scale = Math.max(1, 1 + (target - 1) * k);
  // The viewport centre travels with the zoom and is kept inside the frame, so no edge shows.
  const half = 0.5 / scale, cx = f.x + f.width / 2, cy = f.y + f.height / 2;
  const vx = clamp(0.5 + (cx - 0.5) * kCentre, half, 1 - half), vy = clamp(0.5 + (cy - 0.5) * kCentre, half, 1 - half);
  return { x: -scale * (vx - 0.5), y: -scale * (vy - 0.5), scale, rotate: 0 };
}

export interface PushInOptions { focus?: Partial<FilmRect>; fill?: number; maxScale?: number; intensity?: FilmCameraIntensity; easing?: string }
/** Slow push-in onto a focus rect; at p = 1 the rect fills `fill` of the frame
 * (zoom capped at `maxScale`), with an even zoom in log scale. */
export function pushIn(p: number, { focus, fill = 0.9, maxScale = 2.5, intensity = 'standard', easing = 'ease-in-out' }: PushInOptions = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), f = rectOf(focus);
  const fit = Math.max(1, Math.min(fill / Math.max(f.width, 1e-3), fill / Math.max(f.height, 1e-3), maxScale));
  const target = 1 + (fit - 1) * intensityOf(intensity);
  // Even zoom feels linear in log scale: s = target^k; express it as a fraction of the way.
  const kScale = target === 1 ? k : (target ** k - 1) / (target - 1);
  return zeroed(frameFocus(kScale, k, f, fill, maxScale, intensity));
}

/** Pull-back that isolates the focus: starts framed on it and widens to the full
 * frame; `dim` (0 → dimTo) is for the caller's other elements. */
export function pullBack(p: number, { dimTo = 0.55, ...opts }: PushInOptions & { dimTo?: number } = {}): FilmCameraTransform & { dim: number } {
  p = unit(p);
  const t = pushIn(1 - p, opts), k = ease(opts.easing ?? 'ease-in-out', p);
  return { ...t, dim: clamp(finite(dimTo, 0.55), 0, 1) * k };
}

export interface ParallaxLayer extends FilmCameraTransform { factor: number; blur: number }
/** Parallax drift: one transform per layer. The camera travels `travel` of the frame
 * along `angle` (degrees); a layer with factor f moves f·travel the other way,
 * centred on its rest position, and is overscanned by f·travel so its edges never
 * show. `blur` is a depth-of-field suggestion (fraction of frame height) for layers
 * away from the focal plane (factor 1). */
export function parallax(p: number, { factors = [0.35, 0.7, 1.4], travel = 0.06, angle = 0, easing = 'linear', maxBlur = 0.004 }: { factors?: readonly number[]; travel?: number; angle?: number; easing?: string; maxBlur?: number } = {}): ParallaxLayer[] {
  const k = ease(easing, unit(p)) - 0.5, a = (finite(angle) * Math.PI) / 180;
  return factors.map((f) => {
    const d = finite(travel, 0.06) * finite(f, 1);
    return { x: -Math.cos(a) * d * k, y: -Math.sin(a) * d * k, scale: 1 + Math.abs(d), rotate: 0, factor: f, blur: maxBlur * Math.min(1, Math.abs(Math.log(Math.max(f, 1e-3))) / Math.log(4)) };
  });
}

/** Crash zoom: a fast slam onto the focus with a small overshoot that settles exactly. */
export function crashZoom(p: number, { focus, scale = 2.2, overshoot = 0.08, attack = 0.6, fill = 0.9 }: { focus?: Partial<FilmRect>; scale?: number; overshoot?: number; attack?: number; fill?: number } = {}): FilmCameraTransform {
  const k = dampedSettle(Math.min(1, unit(p) / clamp(finite(attack, 0.6), 0.05, 1)), { overshoot });
  return zeroed(frameFocus(k, Math.min(1, k), rectOf(focus), fill, Math.max(1, finite(scale, 2.2)), 'standard'));
}

type Pair = readonly [number, number];
/** Oblique tilt: the frame as a plane turned by yaw ψ then pitch φ, seen
 * orthographically (the weak-perspective approximation of a real camera): the
 * frame's x axis maps to (cos ψ, sin ψ·sin φ) and its y axis to (0, cos φ). `scale`
 * compensates for the foreshortening; `roll` adds an in-plane rotation. Each pair
 * eases from its first to its second value. */
export function obliqueTilt(p: number, { pitch = [22, 8], yaw = [-16, -6], roll = [0, 0], scale = [1.08, 1.02], easing = 'ease-in-out' }: { pitch?: Pair; yaw?: Pair; roll?: Pair; scale?: Pair; easing?: string } = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), mix = ([a, b]: Pair) => finite(a) + (finite(b) - finite(a)) * k, rad = (d: number) => (d * Math.PI) / 180;
  const phi = rad(mix(pitch)), psi = rad(mix(yaw)), r = rad(mix(roll)), s = mix(scale);
  const A = Math.cos(psi), B = Math.sin(psi) * Math.sin(phi), Cc = 0, D = Math.cos(phi), cr = Math.cos(r), sr = Math.sin(r);
  // matrix = s · R(roll) · [[A, Cc], [B, D]] in column-major canvas order (Cc = 0 keeps +0, not −0).
  return { x: 0, y: 0, scale: s, rotate: r, matrix: [s * (cr * A - sr * B), s * (sr * A + cr * B), s * (cr * Cc - sr * D), s * (sr * Cc + cr * D)] };
}

/** ctx.setTransform arguments for a camera transform on a width × height frame. */
export function toCanvasMatrix(t: FilmCameraTransform, width: number, height: number): [number, number, number, number, number, number] {
  const cx = width / 2, cy = height / 2, rot = t.rotate ?? 0;
  const [a, b, c, d] = t.matrix ?? [t.scale * Math.cos(rot), t.scale * Math.sin(rot), -t.scale * Math.sin(rot), t.scale * Math.cos(rot)];
  // Screen = C + M·(u − C) + (x·w, y·h)
  const e = cx - (a * cx + c * cy) + (t.x ?? 0) * width, f = cy - (b * cx + d * cy) + (t.y ?? 0) * height;
  return [a, b, c, d, e, f];
}
/** Maps a frame point (px) through a camera transform (px). */
export function applyCamera(t: FilmCameraTransform, width: number, height: number, px: number, py: number): FilmPoint {
  const [a, b, c, d, e, f] = toCanvasMatrix(t, width, height);
  return { x: a * px + c * py + e, y: b * px + d * py + f };
}
/** Normalised speed (0 at the ends, 1 at the peak) of the quint in-out used by whip pans. */
export function whipSpeed(p: number): number {
  p = unit(p);
  return p < 0.5 ? (80 * p ** 4) / 5 : (80 * (1 - p) ** 4) / 5;
}
export { easeInOutQuint as whipCurve };

const C0 = 0.5;
const mixPt = (a: FilmPoint, b: FilmPoint, k: number): FilmPoint => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
const pt = (v: Partial<FilmPoint> | undefined, d: FilmPoint): FilmPoint => ({ x: finite(v?.x, d.x), y: finite(v?.y, d.y) });
/** The transform that shows content point `c` at screen point `anchor` with zoom
 * `scale`. With `contain`, the offset is clamped to ±(scale − 1)/2 on each axis, the
 * range in which the scaled frame still covers the screen. */
function place(c: FilmPoint, anchor: FilmPoint, scale: number, contain: boolean): FilmCameraTransform {
  let x = anchor.x - C0 - scale * (c.x - C0), y = anchor.y - C0 - scale * (c.y - C0);
  if (contain) { const m = Math.max(0, (scale - 1) / 2); x = clamp(x, -m, m); y = clamp(y, -m, m); }
  return zeroed({ x, y, scale, rotate: 0 });
}

export interface TrackOptions { from?: Partial<FilmPoint>; to?: Partial<FilmPoint>; anchor?: Partial<FilmPoint>; scale?: number; contain?: boolean; easing?: string }
/** Track (truck): the camera glides at a fixed zoom so the content point travelling
 * from `from` to `to` stays at `anchor` on screen. */
export function track(p: number, { from, to, anchor, scale = 1.5, contain = true, easing = 'ease-in-out' }: TrackOptions = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), s = Math.max(1, finite(scale, 1.5));
  return place(mixPt(pt(from, { x: 0.35, y: 0.5 }), pt(to, { x: 0.65, y: 0.5 }), k), pt(anchor, { x: 0.5, y: 0.5 }), s, contain);
}

/** Point at arc-length fraction k along a polyline. */
export function pointAlong(path: readonly Partial<FilmPoint>[] | undefined, k: number): FilmPoint {
  const pts = (Array.isArray(path) && path.length ? path : [{ x: 0.5, y: 0.5 }]).map((v) => pt(v, { x: 0.5, y: 0.5 }));
  const first = pts[0] as FilmPoint, last = pts[pts.length - 1] as FilmPoint;
  if (pts.length === 1) return first;
  const lens = pts.slice(1).map((b, i) => Math.hypot(b.x - (pts[i] as FilmPoint).x, b.y - (pts[i] as FilmPoint).y)), total = lens.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return first;
  let d = unit(k) * total;
  for (let i = 0; i < lens.length; i++) {
    const len = lens[i] as number;
    if (d <= len || i === lens.length - 1) return mixPt(pts[i] as FilmPoint, pts[i + 1] as FilmPoint, len > 0 ? clamp(d / len, 0, 1) : 1);
    d -= len;
  }
  return last;
}

/** Follow path: the camera follows a subject along a route (a polyline of frame
 * points) at constant speed along its length, keeping it at `anchor`. */
export function followPath(p: number, { path = [{ x: 0.2, y: 0.7 }, { x: 0.5, y: 0.45 }, { x: 0.8, y: 0.6 }], anchor, scale = 1.6, contain = true, easing = 'ease-in-out' }: { path?: readonly Partial<FilmPoint>[]; anchor?: Partial<FilmPoint>; scale?: number; contain?: boolean; easing?: string } = {}): FilmCameraTransform {
  return place(pointAlong(path, ease(easing, unit(p))), pt(anchor, { x: 0.5, y: 0.5 }), Math.max(1, finite(scale, 1.6)), contain);
}

/** Station hop: a flight between two stations that arcs up by `hop` of the frame and
 * pulls the zoom back by `dip` mid-flight, landing without overshoot. */
export function stationHop(p: number, { from, to, anchor, scale = 1.6, hop = 0.08, dip = 0.15, contain = true, easing = 'ease-in-out' }: TrackOptions & { hop?: number; dip?: number } = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), bump = k <= 0 || k >= 1 ? 0 : Math.sin(Math.PI * k), s0 = Math.max(1, finite(scale, 1.6));
  const c = mixPt(pt(from, { x: 0.3, y: 0.55 }), pt(to, { x: 0.7, y: 0.55 }), k);
  c.y -= clamp(finite(hop, 0.08), 0, 0.5) * bump;
  const s = Math.max(1, s0 * (1 - clamp(finite(dip, 0.15), 0, 0.9) * bump));
  return place(c, pt(anchor, { x: 0.5, y: 0.5 }), s, contain);
}

/** Dive: a deep push onto a focus rect through `levels` nested stages, each `speedup`
 * times shorter than the last. Each stage covers an equal share of the zoom in log
 * scale and eases in and out. */
export function dive(p: number, { focus, scale = 4, levels = 1, speedup = 1.5, fill = 0.9, easing = 'ease-in-out' }: { focus?: Partial<FilmRect>; scale?: number; levels?: number; speedup?: number; fill?: number; easing?: string } = {}): FilmCameraTransform {
  p = unit(p);
  const n = clamp(Math.floor(finite(levels, 1)), 1, 6), r = 1 / clamp(finite(speedup, 1.5), 1, 4);
  const durs = Array.from({ length: n }, (_, i) => r ** i), total = durs.reduce((a, b) => a + b, 0);
  let g = 1, start = 0;
  if (p < 1) for (let i = 0; i < n; i++) {
    const end = start + (durs[i] as number) / total;
    if (p <= end || i === n - 1) { g = (i + ease(easing, clamp((p - start) / (end - start), 0, 1))) / n; break; }
    start = end;
  }
  const f = rectOf(focus), maxScale = Math.max(1, finite(scale, 4));
  const fit = Math.max(1, Math.min(fill / Math.max(f.width, 1e-3), fill / Math.max(f.height, 1e-3), maxScale));
  const kScale = fit === 1 ? g : (fit ** g - 1) / (fit - 1);
  return zeroed(frameFocus(kScale, g, f, fill, maxScale, 'standard'));
}

const pairOr = (v: unknown, d: Pair): Pair => (Array.isArray(v) && v.length === 2 ? (v as unknown as Pair) : d);
/** Top-down: the camera rises from an oblique view (pitch degrees) to straight
 * overhead, turning `roll` degrees and pushing between the two `scale` values. */
export function topDown(p: number, { pitch = [30, 0], roll = [-6, 0], scale = [1.1, 1.25], easing = 'ease-in-out' }: { pitch?: Pair; roll?: Pair; scale?: Pair; easing?: string } = {}): FilmCameraTransform {
  return obliqueTilt(p, { pitch: pairOr(pitch, [30, 0]), yaw: [0, 0], roll: pairOr(roll, [-6, 0]), scale: pairOr(scale, [1.1, 1.25]), easing });
}

/** Orbit (2D affine approximation): the camera circles a subject on a ground plane
 * seen from `pitch` degrees above the horizon: M = scale · diag(1, cos φ) · R(θ).
 * Meant for an object layer on a neutral ground, not a full backdrop. */
export function orbit(p: number, { pitch = 35, azimuth = [-20, 20], scale = 1.15, easing = 'ease-in-out' }: { pitch?: number; azimuth?: Pair; scale?: number; easing?: string } = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), rad = (d: number) => (finite(d) * Math.PI) / 180;
  const a0 = finite(azimuth?.[0], -20), a1 = finite(azimuth?.[1], 20);
  const th = rad(a0 + (a1 - a0) * k), cp = Math.cos(rad(clamp(finite(pitch, 35), 0, 89)));
  const s = finite(scale, 1.15), c = Math.cos(th), sn = Math.sin(th);
  return { x: 0, y: 0, scale: s, rotate: th, matrix: [s * c, s * cp * sn, -s * sn, s * cp * c] };
}

/** Rack focus: the camera barely moves (a `creep` push, under 5 %) while the focal
 * plane travels from depth `from` to depth `to`. Each layer in `depths` (0 nearest,
 * 1 farthest) gets a blur (fraction of frame height) in proportion to its distance
 * from the focal plane, capped at `maxBlur`. */
export function rackFocus(p: number, { depths = [0.2, 0.8], from = 0.2, to = 0.8, maxBlur = 0.006, span = 0.5, creep = 0.03, easing = 'ease-in-out' }: { depths?: readonly number[]; from?: number; to?: number; maxBlur?: number; span?: number; creep?: number; easing?: string } = {}): FilmCameraTransform & { focusDepth: number; layers: { depth: number; blur: number }[] } {
  const k = ease(easing, unit(p)), fd = finite(from, 0.2) + (finite(to, 0.8) - finite(from, 0.2)) * k, sp = Math.max(1e-3, finite(span, 0.5));
  const layers = (Array.isArray(depths) ? depths : []).map((d) => ({ depth: finite(d), blur: clamp(finite(maxBlur, 0.006), 0, 0.02) * Math.min(1, Math.abs(finite(d) - fd) / sp) }));
  return { x: 0, y: 0, scale: 1 + clamp(finite(creep, 0.03), 0, 0.05) * k, rotate: 0, focusDepth: fd, layers };
}

/** Inset: the main camera holds the wide while a circular inset grows at `at`
 * showing the focus rect's centre at `zoom`. `clip.r` is a fraction of the frame
 * height (0 at p = 0, `radius` at p = 1). */
export function inset(p: number, { focus, at, radius = 0.2, zoom = 2.5, easing = 'ease-in-out' }: { focus?: Partial<FilmRect>; at?: Partial<FilmPoint>; radius?: number; zoom?: number; easing?: string } = {}): FilmCameraTransform & { inset: FilmCameraTransform & { clip: { kind: 'circle'; cx: number; cy: number; r: number } } } {
  const k = ease(easing, unit(p)), f = rectOf(focus), a = pt(at, { x: 0.76, y: 0.68 });
  const detail = place({ x: f.x + f.width / 2, y: f.y + f.height / 2 }, a, Math.max(1, finite(zoom, 2.5)), false);
  return { ...IDENTITY, inset: { ...detail, clip: { kind: 'circle', cx: a.x, cy: a.y, r: clamp(finite(radius, 0.2), 0, 0.5) * k } } };
}

const PAN_DIRS = { right: [1, 0], left: [-1, 0], down: [0, 1], up: [0, -1] } as const;
/** Page pan: a hard pan by whole pages. The camera travels `pages` × (1 + `gutter`)
 * frames in `direction`, so the next page lands exactly where this one was. */
export function pagePan(p: number, { pages = 1, direction = 'right', gutter = 0, easing = 'ease-in-out' }: { pages?: number; direction?: keyof typeof PAN_DIRS; gutter?: number; easing?: string } = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), [dx, dy] = PAN_DIRS[direction] ?? PAN_DIRS.right, d = finite(pages, 1) * (1 + Math.max(0, finite(gutter)));
  return zeroed({ x: -dx * d * k, y: -dy * d * k, scale: 1, rotate: 0 });
}

/** Smallest zoom at which a frame of `aspect` (width / height) rotated by θ still covers the screen. */
export function coverScale(theta: number, aspect = 16 / 9): number {
  const c = Math.abs(Math.cos(finite(theta))), s = Math.abs(Math.sin(finite(theta))), a = Math.max(1e-3, finite(aspect, 16 / 9));
  return Math.max(1, c + s / a, c + s * a);
}

/** Rotate a quarter: `turns` quarter turns (negative = counter-clockwise) that stop
 * dead on the end angle. With `cover`, the zoom tracks coverScale so no edge shows. */
export function rotateQuarter(p: number, { turns = 1, aspect = 16 / 9, cover = true, easing = 'ease-in-out' }: { turns?: number; aspect?: number; cover?: boolean; easing?: string } = {}): FilmCameraTransform {
  const k = ease(easing, unit(p)), th = clamp(finite(turns, 1), -4, 4) * (Math.PI / 2) * k;
  return { x: 0, y: 0, scale: cover ? coverScale(th, aspect) : 1, rotate: th === 0 ? 0 : th };
}

/** The locked camera: identity throughout. */
export const locked = (): FilmCameraTransform => ({ ...IDENTITY });

/** A camera move by name. Options are move-specific; unknown or junk options fall
 * back to defaults, and every move stays finite. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each move takes its own options shape
export type FilmCameraMove = (p: number, opts?: any) => FilmCameraTransform | ParallaxLayer[];
/** Every camera move by its stable name. Adding one is a reviewed change. */
export const FILM_CAMERA_MOVES: Readonly<Record<string, FilmCameraMove>> = Object.freeze({
  locked, 'push-in': pushIn, 'pull-back': pullBack, parallax, 'crash-zoom': crashZoom, 'oblique-tilt': obliqueTilt,
  track, orbit, 'follow-path': followPath, inset, dive, 'rotate-quarter': rotateQuarter, 'page-pan': pagePan, 'rack-focus': rackFocus, 'top-down': topDown, 'station-hop': stationHop,
});
export const FILM_CAMERA_MOVE_NAMES: readonly string[] = Object.freeze(Object.keys(FILM_CAMERA_MOVES));
