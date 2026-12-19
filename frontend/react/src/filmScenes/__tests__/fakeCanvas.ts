/** ADR 1208 P3 test support: jsdom has no OffscreenCanvas, WebGL or ImageBitmap, so
 * these fakes give the driver a software surface whose "bitmap" is a pixel copy. */
import { vi } from 'vitest';
import { createFilmSceneDriver, type FilmSceneSurface } from '../../../../../contracts/filmSceneDriver.js';
import type { FilmSceneContext } from '../../../../../contracts/filmSceneRenderer.js';

export class Soft2D {
  data = new Uint8ClampedArray(4); width = 1; height = 1; fillStyle = '';
  resize(w: number, h: number) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(w * h * 4); }
  setTransform() { /* identity only */ }
  clearRect() { this.data.fill(0); }
  fillRect(x: number, y: number, w: number, h: number) {
    const v = Number.parseInt(this.fillStyle.slice(1), 16);
    for (let j = Math.max(0, Math.floor(y)); j < Math.min(this.height, Math.floor(y + h)); j++) for (let i = Math.max(0, Math.floor(x)); i < Math.min(this.width, Math.floor(x + w)); i++) this.data.set([(v >> 16) & 255, (v >> 8) & 255, v & 255, 255], (j * this.width + i) * 4);
  }
}
export class FakeGL {
  FRAMEBUFFER = 1; COLOR_BUFFER_BIT = 2; DEPTH_BUFFER_BIT = 4; STENCIL_BUFFER_BIT = 8;
  calls: string[] = [];
  bindFramebuffer() { this.calls.push('bind'); } viewport(_x: number, _y: number, w: number, h: number) { this.calls.push(`viewport ${w}x${h}`); }
  clearColor() { /* recorded by clear */ } clear() { this.calls.push('clear'); }
}
export interface FakeBitmap { pixels: number[]; width: number; height: number; label: string }
export class FakeSurface implements FilmSceneSurface {
  static contexts: Record<string, number> = {};
  static all: FakeSurface[] = [];
  private ctx: Soft2D | FakeGL | null = null;
  private listeners = new Map<string, ((e: Event) => void)[]>();
  private w = 1; private h = 1;
  constructor() { FakeSurface.all.push(this); }
  get width() { return this.w; } set width(v: number) { this.w = v; if (this.ctx instanceof Soft2D) this.ctx.resize(this.w, this.h); }
  get height() { return this.h; } set height(v: number) { this.h = v; if (this.ctx instanceof Soft2D) this.ctx.resize(this.w, this.h); }
  getContext(kind: 'webgl2' | '2d') {
    FakeSurface.contexts[kind] = (FakeSurface.contexts[kind] ?? 0) + 1;
    this.ctx = kind === '2d' ? new Soft2D() : new FakeGL();
    if (this.ctx instanceof Soft2D) this.ctx.resize(this.w, this.h);
    return this.ctx;
  }
  transferToImageBitmap(): ImageBitmap {
    const bitmap: FakeBitmap = { pixels: this.ctx instanceof Soft2D ? Array.from(this.ctx.data) : [], width: this.w, height: this.h, label: this.ctx instanceof FakeGL ? this.ctx.calls.join(',') : '2d' };
    return bitmap as unknown as ImageBitmap;
  }
  addEventListener(type: string, listener: (e: Event) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  fire(type: string) { for (const l of this.listeners.get(type) ?? []) l(new Event(type, { cancelable: true })); }
}
export const soft = (c: FilmSceneContext) => c as unknown as Soft2D;

/** Every <canvas> gets a bitmaprenderer that keeps the last bitmap it received. */
export const lastBitmap = new WeakMap<HTMLCanvasElement, FakeBitmap>();
export function installBitmapRenderer(): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
    if (kind !== 'bitmaprenderer') return null;
    const canvas = this;
    return { transferFromImageBitmap: (b: ImageBitmap | null) => { if (b) lastBitmap.set(canvas, b as unknown as FakeBitmap); } } as unknown as ImageBitmapRenderingContext;
  } as typeof HTMLCanvasElement.prototype.getContext);
}
export function fakeDriver(maxInstances?: number) {
  FakeSurface.contexts = {}; FakeSurface.all = [];
  return createFilmSceneDriver({ createSurface: () => new FakeSurface(), ...(maxInstances ? { maxInstances } : {}) });
}
