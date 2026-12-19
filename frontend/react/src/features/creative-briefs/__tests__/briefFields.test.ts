/**
 * Campaign Studio CRV-01 — the palette and exact-size rules the editor applies.
 * Sabotage (briefFields.ts): letting `parseSize` accept one empty side reds the
 * half-size cases; dropping the range check reds the limit cases; dropping the cap
 * in `parsePalette` reds the cap case.
 */
import { describe, it, expect } from 'vitest';
import { PALETTE_MAX, SIZE_PX, nonHexEntries, paletteOverflow, parsePalette, parseSize } from '../briefFields.js';

describe('parsePalette', () => {
  it('splits on commas and lines, trims, drops empties and repeats', () => {
    expect(parsePalette(' #102030, navy,\n#102030 ,, #FFF ')).toEqual(['#102030', 'navy', '#FFF']);
    expect(parsePalette('')).toEqual([]);
    expect(parsePalette(' , \n ')).toEqual([]);
  });
  it('keeps the first eight and reports how many were over', () => {
    const ten = ['#1', '#2', '#3', '#4', '#5', '#6', '#7', '#8', '#9', '#10'].join(', ');
    expect(PALETTE_MAX).toBe(8);
    expect(parsePalette(ten)).toEqual(['#1', '#2', '#3', '#4', '#5', '#6', '#7', '#8']);
    expect(paletteOverflow(ten)).toBe(2);
    expect(paletteOverflow('#1, #2')).toBe(0);
    expect(paletteOverflow('#1, #1, #1, #1, #1, #1, #1, #1, #1')).toBe(0); // repeats are not over
  });
  it('names the entries the render cannot use as a colour', () => {
    expect(nonHexEntries(['#102030', 'navy', '#fff', '#12345', 'rgb(1,2,3)', '#11223344'])).toEqual(['navy', '#12345', 'rgb(1,2,3)']);
  });
});

describe('parseSize', () => {
  it('both empty is no exact size', () => {
    expect(parseSize('', '  ')).toEqual({ ok: true });
  });
  it('both whole and in range is a size, at and inside the limits', () => {
    expect(parseSize('1080', ' 1350 ')).toEqual({ ok: true, size: { widthPx: 1080, heightPx: 1350 } });
    expect(parseSize(String(SIZE_PX.min), String(SIZE_PX.max))).toEqual({ ok: true, size: { widthPx: 16, heightPx: 16384 } });
  });
  it.each([
    ['1080', ''], ['', '1350'], ['15', '1350'], ['1080', '16385'], ['1080.5', '1350'], ['-1080', '1350'], ['1e3', '1350'], ['wide', '1350'], ['1080px', '1350'],
  ])('refuses %j × %j', (w, h) => {
    expect(parseSize(w, h)).toEqual({ ok: false });
  });
});
