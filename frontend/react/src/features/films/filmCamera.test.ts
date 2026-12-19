// Issue #6682 — in-scene camera moves (contracts/filmCamera.ts). Ported with the
// module from DeckTalk's decktalk/motion/camera.test.mjs.
import { describe, expect, it } from 'vitest';
import * as Camera from '../../../../../contracts/filmCamera.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- the ported assertions read move-specific fields */
// Untyped view of the module: these tests probe junk options and move-specific fields.
const C: any = Camera;
const {
  pushIn, pullBack, parallax, crashZoom, obliqueTilt, dampedSettle, toCanvasMatrix, applyCamera, IDENTITY, whipSpeed,
  track, followPath, pointAlong, stationHop, dive, topDown, orbit, rackFocus, inset, pagePan, rotateQuarter, coverScale, locked,
  FILM_CAMERA_MOVES, FILM_CAMERA_MOVE_NAMES,
} = C;

const ok = (cond: unknown, msg?: string) => expect(Boolean(cond), msg).toBe(true);
const eq = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toBe(b);
const deq = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toEqual(b);

describe('film camera moves', () => {
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;
const focus = { x: 0.6, y: 0.1, width: 0.25, height: 0.25 };

  it('dampedSettle overshoots once and lands exactly at rest', () => {
  eq(dampedSettle(0), 0); eq(dampedSettle(1), 1); eq(dampedSettle(-2), 0); eq(dampedSettle(NaN), 0);
  const v = Array.from({ length: 1001 }, (_, i) => dampedSettle(i / 1000));
  const peak = Math.max(...v);
  ok(near(peak, 1.1, 0.01), `peak ${peak}`);
  ok(near(dampedSettle(0.999), 1, 1e-4) && near(dampedSettle(1e-4), 0, 1e-4), 'continuous at both ends');
  ok(Math.abs(dampedSettle(0.999) - dampedSettle(0.998)) < 1e-5, 'zero slope at the end');
});

  it('pushIn starts at identity and frames the focus rect at the end', () => {
  deq(pushIn(0, { focus }), IDENTITY);
  const end = pushIn(1, { focus, fill: 0.9 });
  ok(near(end.scale, Math.min(0.9 / 0.25, 2.5)));
  // The focus rect is fully on screen and no outside edge shows.
  const W = 1280, H = 720, tl = applyCamera(end, W, H, focus.x * W, focus.y * H), br = applyCamera(end, W, H, (focus.x + focus.width) * W, (focus.y + focus.height) * H);
  ok(tl.x >= -1e-6 && tl.y >= -1e-6 && br.x <= W + 1e-6 && br.y <= H + 1e-6);
  for (let i = 0; i <= 50; i++) {
    const t = pushIn(i / 50, { focus }), a = applyCamera(t, W, H, 0, 0), b = applyCamera(t, W, H, W, H);
    ok(a.x <= 1e-6 && a.y <= 1e-6 && b.x >= W - 1e-6 && b.y >= H - 1e-6, 'the frame always covers the screen');
  }
  // Even zoom: scale is geometric in eased progress.
  ok(pushIn(0.5, { focus, easing: 'linear' }).scale - Math.sqrt(2.5) < 1e-9);
  ok(pushIn(1, { focus, intensity: 'subtle' }).scale < end.scale);
});

  it('pullBack mirrors pushIn and dims the neighbours', () => {
  const a = pullBack(0, { focus }), b = pullBack(1, { focus });
  ok(near(a.scale, pushIn(1, { focus }).scale) && a.dim === 0);
  deq({ x: b.x, y: b.y, scale: b.scale, rotate: b.rotate }, IDENTITY);
  ok(near(b.dim, 0.55));
});

  it('parallax: layers move in proportion to their factor and never expose an edge', () => {
  const W = 1920, H = 1080;
  for (const p of [0, 0.3, 0.5, 1]) {
    const layers = parallax(p);
    eq(layers.length, 3);
    for (const l of layers) {
      const a = applyCamera(l, W, H, 0, 0), b = applyCamera(l, W, H, W, H);
      ok(a.x <= 1e-6 && b.x >= W - 1e-6 && a.y <= 1e-6 && b.y >= H - 1e-6, `factor ${l.factor} at ${p}`);
    }
  }
  const [s, m, f] = parallax(1).map((l: any) => l.x), [s0, , f0] = parallax(0).map((l: any) => l.x);
  ok(near((f - f0) / (s - s0), 1.4 / 0.35), 'displacement ratio equals the factor ratio');
  ok(m < 0 && f < m);
  eq(parallax(0.5, { factors: [1] })[0].blur, 0, 'the focal plane is sharp');
});

  it('crashZoom slams in fast, overshoots, and settles exactly on the end framing', () => {
  deq(crashZoom(0, { focus }), IDENTITY);
  const end = crashZoom(1, { focus, scale: 2 });
  ok(near(end.scale, 2));
  ok(crashZoom(0.15, { focus, scale: 2 }).scale > 1.5, 'most of the zoom happens early');
  const peak = Math.max(...Array.from({ length: 200 }, (_, i) => crashZoom(i / 199, { focus, scale: 2 }).scale));
  ok(peak > 2 && peak < 2.2);
  deq(crashZoom(0.6, { focus, scale: 2 }), end, 'at rest after the attack');
});

  it('obliqueTilt is the orthographic projection of a turned plane', () => {
  const t = obliqueTilt(1, { pitch: [30, 30], yaw: [0, 0], scale: [1, 1] });
  ok(near(t.matrix[0], 1) && near(t.matrix[1], 0) && near(t.matrix[2], 0) && near(t.matrix[3], Math.cos(Math.PI / 6)));
  const y = obliqueTilt(0, { pitch: [0, 0], yaw: [40, 0], scale: [1, 1] });
  ok(near(y.matrix[0], Math.cos((40 * Math.PI) / 180)) && near(y.matrix[3], 1));
  const flat = obliqueTilt(1, { pitch: [20, 0], yaw: [10, 0], scale: [1.1, 1] });
  deq(flat.matrix.map((v: number) => Math.round(v * 1e12) / 1e12), [1, 0, 0, 1], 'ends flat when asked');
});

  it('toCanvasMatrix keeps the frame centre fixed for a pure zoom', () => {
  const [a, b, c, d, e, f] = toCanvasMatrix({ x: 0, y: 0, scale: 2, rotate: 0 }, 1280, 720);
  ok(near(a * 640 + c * 360 + e, 640) && near(b * 640 + d * 360 + f, 360));
  eq(whipSpeed(0), 0); eq(whipSpeed(1), 0); eq(whipSpeed(0.5), 1);
});

  it('every move is pure and seekable: the same p gives the same transform', () => {
  for (const p of [0, 0.13, 0.5, 0.77, 1]) {
    for (const move of [pushIn, pullBack, crashZoom, obliqueTilt, parallax]) deq(move(p, { focus }), move(p, { focus }));
  }
});

const W = 1280, H = 720;
/** Every screen corner, mapped back through the camera, lies inside the frame. */
const covers = (t: any) => {
  const [a, b, c, d, e, f] = toCanvasMatrix(t, W, H), det = a * d - b * c;
  return ([[0, 0], [W, 0], [0, H], [W, H]] as const).every(([X, Y]) => {
    const u = (d * (X - e) - c * (Y - f)) / det, v = (-b * (X - e) + a * (Y - f)) / det;
    return u >= -1e-6 && u <= W + 1e-6 && v >= -1e-6 && v <= H + 1e-6;
  });
};
const samples = (move: any, opts: any, n = 60): any[] => Array.from({ length: n + 1 }, (_, i) => move(i / n, opts));
const monotone = (xs: number[], dir: number) => xs.every((v, i) => i === 0 || dir * (v - (xs[i - 1] as number)) >= -1e-12);
const screenOf = (t: any, u: { x: number; y: number }) => applyCamera(t, W, H, u.x * W, u.y * H);

  it('CAMERA names every move; style names map onto functions', () => {
  deq(FILM_CAMERA_MOVE_NAMES, ['locked', 'push-in', 'pull-back', 'parallax', 'crash-zoom', 'oblique-tilt', 'track', 'orbit', 'follow-path', 'inset', 'dive', 'rotate-quarter', 'page-pan', 'rack-focus', 'top-down', 'station-hop']);
  for (const name of FILM_CAMERA_MOVE_NAMES) eq(typeof FILM_CAMERA_MOVES[name], 'function', name);
  deq(locked(0.4), IDENTITY);
});

  it('every move is finite everywhere, including for junk input', () => {
  const finiteDeep = (v: any): boolean => (typeof v === 'number' ? Number.isFinite(v) : v && typeof v === 'object' ? Object.values(v).every(finiteDeep) : true);
  for (const name of FILM_CAMERA_MOVE_NAMES) for (const p of [-1, 0, 1e-9, 0.25, 0.5, 0.999, 1, 2, NaN, Infinity]) {
    ok(finiteDeep(FILM_CAMERA_MOVES[name](p, { focus })), `${name}(${p})`);
    if (name !== 'oblique-tilt') ok(finiteDeep(FILM_CAMERA_MOVES[name](p, { scale: NaN, pages: NaN, turns: NaN, pitch: NaN, levels: NaN, path: [], depths: [NaN] })), `${name}(${p}) junk options`);
    deq(FILM_CAMERA_MOVES[name](p, { focus }), FILM_CAMERA_MOVES[name](p, { focus }), `${name} is pure`);
  }
});

  it('track keeps the travelling point on the anchor, glides one way and never shows an edge', () => {
  const opts = { from: { x: 0.35, y: 0.5 }, to: { x: 0.65, y: 0.5 }, anchor: { x: 0.6, y: 0.5 }, scale: 1.5, contain: false };
  const a = track(0, opts), b = track(1, opts);
  ok(near(screenOf(a, opts.from).x, 0.6 * W, 1e-6) && near(screenOf(b, opts.to).x, 0.6 * W, 1e-6), 'exact start and end');
  ok(near(a.x, 0.6 - 0.5 - 1.5 * (0.35 - 0.5)) && near(b.x, 0.6 - 0.5 - 1.5 * 0.15) && a.scale === 1.5 && b.y === 0);
  const xs = samples(track, opts).map(t => t.x);
  ok(monotone(xs, -1), 'the content moves one way');
  ok(samples(track, { ...opts, contain: true }).every(covers));
  ok(monotone(samples(track, { ...opts, contain: true }).map(t => t.x), -1));
  ok(samples(track, { from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, scale: 1.2 }).every(covers), 'contain clamps far targets');
});

  it('followPath moves at constant speed along the route and starts and ends on its ends', () => {
  const path: any = [{ x: 0.3, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 0.5, y: 0.7 }];
  deq(pointAlong(path, 0), path[0]); deq(pointAlong(path, 1), path[2]);
  ok(near(pointAlong(path, 0.5).x, 0.5) && near(pointAlong(path, 0.75).y, 0.6));
  const opts = { path, scale: 2, contain: false, easing: 'linear' };
  ok(near(screenOf(followPath(0, opts), path[0]).x, W / 2, 1e-6) && near(screenOf(followPath(1, opts), path[2]).y, H / 2, 1e-6));
  deq(pointAlong([], 0.3), { x: 0.5, y: 0.5 });
  ok(samples(followPath, { path }).every(covers));
});

  it('stationHop lands exactly like a track, arcs up and pulls back mid-flight without overshoot', () => {
  const o = { from: { x: 0.3, y: 0.55 }, to: { x: 0.7, y: 0.55 }, scale: 1.6 };
  deq(stationHop(0, o), track(0, { ...o, anchor: { x: 0.5, y: 0.5 } }));
  deq(stationHop(1, o), track(1, { ...o, anchor: { x: 0.5, y: 0.5 } }));
  const mid = stationHop(0.5, o);
  ok(mid.scale < 1.6 && mid.scale >= 1);
  const ss = samples(stationHop, o).map(t => t.scale);
  ok(Math.max(...ss) <= 1.6 + 1e-12, 'the zoom never overshoots the station framing');
  ok(monotone(samples(stationHop, o).map(t => t.x), -1));
  ok(samples(stationHop, o).every(covers));
});

  it('dive zooms one way onto the focus, each level faster than the last', () => {
  deq(dive(0, { focus }), IDENTITY);
  const end = dive(1, { focus, scale: 4 });
  ok(near(end.scale, Math.min(0.9 / 0.25, 4)));
  ok(monotone(samples(dive, { focus, levels: 3 }, 120).map(t => t.scale), 1));
  ok(samples(dive, { focus, levels: 3 }).every(covers));
  // Three levels at speedup 1.5: durations ∝ 1, 2/3, 4/9; the level boundaries sit at those cumulative times.
  const total = 1 + 2 / 3 + 4 / 9, b1 = 1 / total, b2 = (1 + 2 / 3) / total, fit = 3.6;
  ok(near(dive(b1, { focus, levels: 3 }).scale, fit ** (1 / 3), 1e-9) && near(dive(b2, { focus, levels: 3 }).scale, fit ** (2 / 3), 1e-9));
  ok(b2 - b1 < b1 && 1 - b2 < b2 - b1);
});

  it('topDown ends straight overhead; orbit is a turned, foreshortened plane', () => {
  const t = topDown(1);
  deq(t.matrix.map((v: number) => Math.round(v * 1e12) / 1e12), [1.25, 0, 0, 1.25]);
  ok(topDown(0).matrix[3] < topDown(0).matrix[0], 'foreshortened at the start');
  const rad = (d: number) => (d * Math.PI) / 180, cp = Math.cos(rad(35));
  const a = orbit(0), b = orbit(1);
  ok(near(a.rotate, rad(-20)) && near(b.rotate, rad(20)));
  ok(near(b.matrix[0], 1.15 * Math.cos(rad(20))) && near(b.matrix[1], 1.15 * cp * Math.sin(rad(20))) && near(b.matrix[2], -1.15 * Math.sin(rad(20))) && near(b.matrix[3], 1.15 * cp * Math.cos(rad(20))));
  const det = (m: any) => m[0] * m[3] - m[1] * m[2];
  for (const o of samples(orbit, {})) ok(near(det(o.matrix), 1.15 ** 2 * cp), 'area scales by cos(pitch) only');
  ok(monotone(samples(orbit, {}).map(o => o.rotate), 1));
  const flat = orbit(0.5, { pitch: 0, azimuth: [0, 0], scale: 1 });
  deq(flat.matrix.map((v: number) => Math.round(v * 1e12) / 1e12 + 0), [1, 0, 0, 1]);
});

  it('rackFocus moves the focal plane between depths with a creep under 5 %', () => {
  const a = rackFocus(0), b = rackFocus(1);
  deq(a.layers.map((l: any) => l.blur), [0, 0.006]); deq(b.layers.map((l: any) => l.blur), [0.006, 0]);
  eq(a.scale, 1); ok(near(b.scale, 1.03));
  ok(rackFocus(1, { creep: 0.5 }).scale <= 1.05);
  ok(monotone(samples(rackFocus, {}).map(t => t.layers[1].blur), -1));
});

  it('inset holds the wide and grows a circle showing the focus centre', () => {
  const a = inset(0, { focus }), b = inset(1, { focus, at: { x: 0.75, y: 0.7 }, radius: 0.2, zoom: 3 });
  eq(a.inset.clip.r, 0); ok(near(b.inset.clip.r, 0.2));
  deq({ x: b.x, y: b.y, scale: b.scale, rotate: b.rotate }, IDENTITY);
  const c = screenOf(b.inset, { x: focus.x + focus.width / 2, y: focus.y + focus.height / 2 });
  ok(near(c.x, 0.75 * W, 1e-6) && near(c.y, 0.7 * H, 1e-6) && b.inset.scale === 3);
  ok(monotone(samples(inset, { focus }).map(t => t.inset.clip.r), 1));
});

  it('pagePan lands exactly a page over; rotateQuarter stops on 90° and keeps the screen covered', () => {
  deq(pagePan(0), IDENTITY);
  deq(pagePan(1, { pages: 2, direction: 'left', gutter: 0.1 }), { x: 2.2, y: 0, scale: 1, rotate: 0 });
  deq(pagePan(1, { direction: 'down' }), { x: 0, y: -1, scale: 1, rotate: 0 });
  ok(monotone(samples(pagePan, {}).map(t => t.x), -1));
  deq(rotateQuarter(0), IDENTITY);
  const end = rotateQuarter(1);
  eq(end.rotate, Math.PI / 2); ok(near(end.scale, 16 / 9));
  eq(rotateQuarter(1, { turns: -1, cover: false }).rotate, -Math.PI / 2);
  ok(monotone(samples(rotateQuarter, {}).map(t => t.rotate), 1));
  ok(samples(rotateQuarter, {}, 90).every(covers), 'no edge shows during the turn');
  ok(coverScale(0) === 1 && near(coverScale(Math.PI / 2, 1), 1));
});
});
