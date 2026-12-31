/**
 * ADR 0951 P5 (BEH-17) — the heat map's filters in the page address, so a view can be
 * sent to a colleague. Pure.
 *
 * The link grants nothing: the person who opens it makes the same reads with their own
 * access. Every value is checked against what the panel offers and an unknown one is
 * dropped. The filters belong to one client (`org`): for any other they are ignored, so
 * switching client never carries a page or version across.
 */
import { HEAT_SOURCES, type HeatDevice, type HeatSource } from './analyticsClient.js';
import type { HeatWindow } from './HeatCompare.js';

export type HeatMode = 'clicks' | 'scroll' | 'attention';
export interface HeatFilters {
  page: string; device: HeatDevice; days: HeatWindow; mode: HeatMode;
  arm: string; source: HeatSource | ''; layout?: number | undefined; compare: string;
}

const ORG = 'org';
const KEY = { page: 'heatPage', device: 'heatDevice', days: 'heatDays', mode: 'heatView', arm: 'heatVersion', source: 'heatSource', layout: 'heatLayout', compare: 'heatCompare' } as const;
const DEVICES: readonly HeatDevice[] = ['all', 'desktop', 'tablet', 'mobile'];
const WINDOWS: readonly HeatWindow[] = [7, 30, 90];
const MODES: readonly HeatMode[] = ['clicks', 'scroll', 'attention'];
export const NO_FILTERS: HeatFilters = { page: '', device: 'all', days: 30, mode: 'clicks', arm: '', source: '', compare: '' };

export function readHeatFilters(params: URLSearchParams, orgId: string): HeatFilters {
  if (params.get(ORG) !== orgId) return NO_FILTERS;
  const get = (k: keyof typeof KEY): string => params.get(KEY[k]) ?? '';
  const layout = get('layout');
  return {
    page: get('page'),
    device: DEVICES.find((d) => d === get('device')) ?? NO_FILTERS.device,
    days: WINDOWS.find((d) => String(d) === get('days')) ?? NO_FILTERS.days,
    mode: MODES.find((m) => m === get('mode')) ?? NO_FILTERS.mode,
    arm: get('arm').slice(0, 200),
    source: HEAT_SOURCES.find((s) => s === get('source')) ?? '',
    ...(/^\d{1,9}$/.test(layout) ? { layout: Number(layout) } : {}),
    compare: get('compare').slice(0, 210),
  };
}

/** The address parameters without any heat filter (and without the client they were for). */
export function withoutHeatFilters(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const k of [ORG, ...Object.values(KEY)]) next.delete(k);
  return next;
}

/** The address parameters for these filters; the page and the client are always named, a
 *  filter at its default is left out, and parameters that are not ours are kept. */
export function withHeatFilters(params: URLSearchParams, orgId: string, f: HeatFilters): URLSearchParams {
  const next = withoutHeatFilters(params);
  next.set(ORG, orgId);
  for (const k of Object.keys(KEY) as Array<keyof typeof KEY>) {
    const v = f[k];
    if (v !== undefined && v !== '' && v !== NO_FILTERS[k]) next.set(KEY[k], String(v));
  }
  return next;
}

/** True when the address holds heat filters made for another client. */
export function heatFiltersForAnother(params: URLSearchParams, orgId: string): boolean {
  return params.get(ORG) !== orgId && Object.values(KEY).some((k) => params.has(k));
}
