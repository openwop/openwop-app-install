/**
 * Campaign Studio PRO-06 (part) — where a production plan asks for more than it
 * has: skills the team lacks for in-house work, items that add up to more than
 * the plan's own total, dates that do not fit, and a cost above the whole
 * campaign budget.
 *
 * Every warning is arithmetic on the saved plan (and, for the last one, on the
 * campaign brief the plan was made from). Nothing here judges; a plan can still be
 * approved. A check that could not be made says so and never passes as "fine".
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatCurrency } from '../../i18n/format.js';
import { Notice } from '../../ui/Notice.js';
import { listBriefs } from '../campaign-brief/campaignBriefClient.js';
import type { ProductionPlan } from './productionClient.js';

export type ScopeWarning =
  | { code: 'skills_missing'; asset: string; skills: string[] }
  | { code: 'items_exceed_total'; itemsMin: number; totalMax: number; currency: string }
  | { code: 'milestone_after_delivery'; deliverable: string; date: string; delivery: string }
  | { code: 'delivery_passed'; delivery: string }
  | { code: 'over_campaign_budget'; planMin: number; campaign: number; currency: string };

/** A campaign's whole budget in major units (dollars, not cents). */
export interface CampaignBudget { total: number; currency: string }

type Money = { min: number; max: number; currency: string } | undefined;
const usable = (b: Money): b is { min: number; max: number; currency: string } =>
  !!b && Number.isFinite(b.min) && Number.isFinite(b.max) && b.max > 0 && b.max >= b.min && !!b.currency;
const sameCurrency = (a: string, b: string): boolean => a.trim().toUpperCase() === b.trim().toUpperCase();

/** The calendar day a plan date names (`YYYY-MM-DD`, with or without a time), or
 *  null. A date in words ("week 3") is not compared: guessing it would invent a warning. */
export function planDay(raw: string | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec((raw ?? '').trim());
  if (!m) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day ? null : day;
}

/** A brief's budget as major units. Minor units per currency come from the
 *  platform's own currency table, so JPY is not divided by 100. Null when the
 *  brief plans no total or names no valid currency. */
export function campaignBudgetOf(budget: { totalMinor?: number; currency?: string } | undefined): CampaignBudget | null {
  const currency = budget?.currency?.trim().toUpperCase();
  const minor = budget?.totalMinor;
  if (!currency || typeof minor !== 'number' || !Number.isFinite(minor) || minor <= 0) return null;
  try {
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    return { total: minor / 10 ** digits, currency };
  } catch { return null; }
}

export function scopeWarnings(
  plan: Pick<ProductionPlan, 'recommendations' | 'totalBudget' | 'timeline' | 'status'>,
  opts: { today: string; campaignBudget?: CampaignBudget | null },
): ScopeWarning[] {
  const out: ScopeWarning[] = [];
  const recs = plan.recommendations ?? [];

  // Skills: work kept in-house (wholly or partly) that the plan itself says the team lacks skills for.
  for (const r of recs) {
    if (r.executionRoute !== 'internal' && r.executionRoute !== 'hybrid') continue;
    const skills = (r.internalMatch?.gaps ?? []).map((g) => g.trim()).filter(Boolean);
    if (skills.length > 0) out.push({ code: 'skills_missing', asset: r.assetType, skills });
  }

  // Budget: the items' lowest costs already exceed the plan's highest total.
  const total = usable(plan.totalBudget) ? plan.totalBudget : null;
  if (total) {
    const costed = recs.map((r) => r.budget).filter(usable);
    if (costed.length > 0 && costed.every((b) => sameCurrency(b.currency, total.currency))) {
      const itemsMin = costed.reduce((sum, b) => sum + b.min, 0);
      if (itemsMin > total.max) out.push({ code: 'items_exceed_total', itemsMin, totalMax: total.max, currency: total.currency });
    }
    const campaign = opts.campaignBudget;
    if (campaign && sameCurrency(campaign.currency, total.currency) && total.min > campaign.total) {
      out.push({ code: 'over_campaign_budget', planMin: total.min, campaign: campaign.total, currency: total.currency });
    }
  }

  // Time: a milestone after the delivery date, and a delivery date already gone.
  const deliveryRaw = plan.timeline?.estimatedDeliveryDate;
  const delivery = planDay(deliveryRaw);
  if (delivery) {
    for (const m of plan.timeline?.milestones ?? []) {
      const day = planDay(m.date);
      if (day && day > delivery) out.push({ code: 'milestone_after_delivery', deliverable: m.deliverable, date: day, delivery });
    }
    if (plan.status !== 'completed' && delivery < opts.today) out.push({ code: 'delivery_passed', delivery });
  }
  return out;
}

type BudgetRead = { state: 'none' } | { state: 'loading' } | { state: 'failed' } | { state: 'read'; budget: CampaignBudget | null };

export function PlanScope({ orgId, plan }: { orgId: string; plan: ProductionPlan }): JSX.Element | null {
  const { t } = useTranslation('production');
  const briefId = plan.briefId;
  const [read, setRead] = useState<BudgetRead>(briefId ? { state: 'loading' } : { state: 'none' });
  useEffect(() => {
    if (!briefId) { setRead({ state: 'none' }); return undefined; }
    let live = true;
    setRead({ state: 'loading' });
    listBriefs(orgId)
      .then((briefs) => { if (live) setRead({ state: 'read', budget: campaignBudgetOf(briefs.find((b) => b.id === briefId)?.budget) }); })
      .catch(() => { if (live) setRead({ state: 'failed' }); });
    return () => { live = false; };
  }, [orgId, briefId]);

  const warnings = scopeWarnings(plan, { today: new Date().toISOString().slice(0, 10), campaignBudget: read.state === 'read' ? read.budget : null });
  if (warnings.length === 0 && read.state !== 'failed') return null;
  const text = (w: ScopeWarning): string => {
    switch (w.code) {
      case 'skills_missing': return t('scope_skills_missing', { asset: w.asset, skills: w.skills.join(', ') });
      case 'items_exceed_total': return t('scope_items_exceed_total', { items: formatCurrency(w.itemsMin, w.currency), total: formatCurrency(w.totalMax, w.currency) });
      case 'milestone_after_delivery': return t('scope_milestone_after_delivery', { deliverable: w.deliverable, date: w.date, delivery: w.delivery });
      case 'delivery_passed': return t('scope_delivery_passed', { delivery: w.delivery });
      case 'over_campaign_budget': return t('scope_over_campaign_budget', { plan: formatCurrency(w.planMin, w.currency), campaign: formatCurrency(w.campaign, w.currency) });
    }
  };
  return (
    <section className="u-grid u-gap-1" aria-label={t('scopeHeading')} data-testid="plan-scope">
      {warnings.map((w, i) => <Notice key={i} variant="warning">{text(w)}</Notice>)}
      {read.state === 'failed' ? <p className="u-m-0 u-text-sm muted" data-testid="plan-scope-unread">{t('scopeBudgetUnread')}</p> : null}
    </section>
  );
}
