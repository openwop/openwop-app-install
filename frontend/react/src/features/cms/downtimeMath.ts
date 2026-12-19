/**
 * ADR 1243 D4 — the `downtimeCalc` section's fixed arithmetic. Pure and deterministic.
 *
 * The frontend renderer recomputes as the reader answers, and the prerender describes
 * the model, so the same functions live on both halves: this file and
 * `backend/typescript/src/features/cms/downtimeMath.ts`. `backend/typescript/test/adr1243-cms-site-port-blocks.test.ts`
 * runs both over one case table, so the copies cannot drift (the ADR 1105 D7 rule).
 *
 * The model is the section's authored data (industries, bands, support levels and three
 * rates); the input is the reader's answers. A missing or non-positive input gives no
 * result, never a guess.
 */

export interface DowntimeBand { max: number; points: number }
export interface DowntimeModel {
  industries: readonly { ecom: number; retail: number; wholesale: number }[];
  sizes: readonly { points: number }[];
  hoursOptions: readonly { hours: number; points: number }[];
  ordersBands: readonly DowntimeBand[];
  laborBands: readonly DowntimeBand[];
  ecomBands: readonly DowntimeBand[];
  supportLevels: readonly { min: number; max: number }[];
  /** Loaded cost of one worker-hour. */
  laborRate: number;
  /** The share of a worker-hour lost while the system is down (0–1). */
  productivityLoss: number;
  /** Hours of disruption per hour of downtime, recovery included. */
  recoveryMultiplier: number;
}

export interface OrderMix { ecom: number; retail: number; wholesale: number }

export interface DowntimeInput {
  /** Indexes into the model's lists. */
  size: number;
  industry: number;
  hoursOption: number;
  ordersPerDay: number;
  laborForce: number;
  downtimeHours: number;
  /** Percentages that total 100. */
  mix: OrderMix;
  /** The reader's own average order value; replaces the weighted one when set. */
  customAov?: number | undefined;
}

export interface DowntimeResult {
  delayedOrders: number;
  aov: number;
  revenue: number;
  laborCost: number;
  disruptionHours: number;
  points: number;
  /** Index into `supportLevels`, or -1 when no level covers the points. */
  level: number;
}

const positive = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** The first band whose `max` the value does not exceed; past every band, the last one. */
export function bandPoints(bands: readonly DowntimeBand[], value: number): number {
  if (bands.length === 0) return 0;
  for (const b of bands) if (value <= b.max) return b.points;
  return bands[bands.length - 1]!.points;
}

/** The mix-weighted average order value for one industry. */
export function weightedAov(aov: OrderMix, mix: OrderMix): number {
  return (mix.ecom / 100) * aov.ecom + (mix.retail / 100) * aov.retail + (mix.wholesale / 100) * aov.wholesale;
}

/** True when the three shares total 100 (to a hundredth, so dragged fractions pass). */
export function mixIsWhole(mix: OrderMix): boolean {
  return Math.abs(mix.ecom + mix.retail + mix.wholesale - 100) < 0.01;
}

/**
 * Linked sliders: one channel takes `value` (clamped to 1–100) and the other two share
 * what is left in proportion to their current values; with both at 0 they split it evenly.
 */
export function rebalanceMix(mix: OrderMix, key: keyof OrderMix, value: number): OrderMix {
  const v = Math.min(100, Math.max(1, value));
  const [a, b] = (['ecom', 'retail', 'wholesale'] as const).filter((k) => k !== key) as [keyof OrderMix, keyof OrderMix];
  const rest = 100 - v;
  const sum = mix[a] + mix[b];
  const first = sum > 0 ? Math.round((mix[a] / sum) * rest) : Math.floor(rest / 2);
  return { ...mix, [key]: v, [a]: first, [b]: rest - first } as OrderMix;
}

export function computeDowntime(model: DowntimeModel, input: DowntimeInput): DowntimeResult | null {
  const industry = model.industries[input.industry];
  const size = model.sizes[input.size];
  const hours = model.hoursOptions[input.hoursOption];
  if (!industry || !size || !hours || !positive(hours.hours)) return null;
  if (!positive(input.ordersPerDay) || !positive(input.laborForce) || !positive(input.downtimeHours)) return null;
  if (!mixIsWhole(input.mix)) return null;
  const delayedOrders = (input.ordersPerDay / hours.hours) * input.downtimeHours;
  const aov = positive(input.customAov) ? input.customAov : weightedAov(industry, input.mix);
  const points = size.points + bandPoints(model.ordersBands, input.ordersPerDay)
    + bandPoints(model.laborBands, input.laborForce) + hours.points + bandPoints(model.ecomBands, input.mix.ecom);
  return {
    delayedOrders,
    aov,
    revenue: delayedOrders * aov,
    laborCost: input.laborForce * model.laborRate * input.downtimeHours * model.productivityLoss,
    disruptionHours: input.downtimeHours * model.recoveryMultiplier,
    points,
    level: model.supportLevels.findIndex((l) => points >= l.min && points <= l.max),
  };
}
