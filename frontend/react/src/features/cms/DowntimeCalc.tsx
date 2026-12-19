/**
 * ADR 1243 D4 — the `downtimeCalc` section: a four-step estimator (a guess, the
 * operation, the order mix, the result). The arithmetic is `downtimeMath.ts`, shared
 * with the server; the model (industries, bands, levels, rates) and every visible
 * word are the section's data, with the locale's own words where a label is unset.
 * Nothing the reader enters leaves the page.
 */
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useFormat } from '../../i18n/useFormat.js';
import { Button } from '../../ui/Button.js';
import { CtaLink } from './CtaLink.js';
import { headingSlug } from './headingSlug.js';
import { SectionTitle } from './SectionTitle.js';
import { useSectionAnchor } from './sectionAnchor.js';
import { HeadingText, stripHeadingEmphasis } from './headingEmphasis.js';
import { computeDowntime, mixIsWhole, rebalanceMix, weightedAov, type DowntimeModel, type OrderMix } from './downtimeMath.js';

type Raw = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const rows = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter((x): x is Raw => typeof x === 'object' && x !== null) : []);

/** The authored model, read defensively (the server validated it on save). */
export function downtimeModel(d: Raw): DowntimeModel {
  const band = (k: string) => rows(d[k]).map((r) => ({ max: num(r.max), points: num(r.points) }));
  return {
    industries: rows(d.industries).map((r) => ({ ecom: num(r.ecom), retail: num(r.retail), wholesale: num(r.wholesale) })),
    sizes: rows(d.sizes).map((r) => ({ points: num(r.points) })),
    hoursOptions: rows(d.hoursOptions).map((r) => ({ hours: num(r.hours), points: num(r.points) })),
    ordersBands: band('ordersBands'), laborBands: band('laborBands'), ecomBands: band('ecomBands'),
    supportLevels: rows(d.supportLevels).map((r) => ({ min: num(r.min), max: num(r.max) })),
    laborRate: num(d.laborRate), productivityLoss: num(d.productivityLoss), recoveryMultiplier: num(d.recoveryMultiplier),
  };
}

/** A positive number typed by a reader ("20,000" reads 20000), else null. */
export function readPositive(v: string): number | null {
  const s = v.replace(/,/g, '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}

const CUSTOM = 'custom';
type Step = 'intro' | 'operation' | 'mix' | 'results';

export function DowntimeCalc({ d, sx }: { d: Raw; sx: string }): JSX.Element {
  const anchor = useSectionAnchor();
  const { t } = useTranslation('cms');
  const fmt = useFormat();
  const uid = useId();
  const label = (k: string, fallback?: string): string => str(d[k]) || (fallback ? t(fallback) : '');
  const currency = str(d.currency) || 'USD';
  const money = (v: number): string => fmt.currency(Math.round(v), currency, { maximumFractionDigits: 0, minimumFractionDigits: 0 });
  const model = downtimeModel(d);
  const initialMix = (): OrderMix => {
    const m = { ecom: num(d.mixEcom, NaN), retail: num(d.mixRetail, NaN), wholesale: num(d.mixWholesale, NaN) };
    return [m.ecom, m.retail, m.wholesale].every(Number.isFinite) && mixIsWhole(m) ? m : { ecom: 34, retail: 33, wholesale: 33 };
  };
  const guesses = (Array.isArray(d.guesses) ? d.guesses : []).filter((g): g is number => typeof g === 'number' && g > 0);

  const [step, setStep] = useState<Step>('intro');
  const [guess, setGuess] = useState<number | null>(null);
  const [size, setSize] = useState('');
  const [industry, setIndustry] = useState('');
  const [orders, setOrders] = useState('');
  const [labor, setLabor] = useState('');
  const [hours, setHours] = useState('');
  const [duration, setDuration] = useState('');
  const [customHours, setCustomHours] = useState('');
  const [mix, setMix] = useState<OrderMix>(initialMix);
  const [aovText, setAovText] = useState('');
  const [useAov, setUseAov] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const durationHours = duration === CUSTOM ? readPositive(customHours) : duration ? num(rows(d.durations)[Number(duration)]?.hours) : null;
  const customAov = useAov ? readPositive(aovText) : null;
  const input = {
    size: Number(size), industry: Number(industry), hoursOption: Number(hours),
    ordersPerDay: readPositive(orders) ?? 0, laborForce: readPositive(labor) ?? 0, downtimeHours: durationHours ?? 0,
    mix, customAov: customAov ?? undefined,
  };

  const reset = (): void => {
    setStep('intro'); setGuess(null); setSize(''); setIndustry(''); setOrders(''); setLabor(''); setHours('');
    setDuration(''); setCustomHours(''); setMix(initialMix()); setAovText(''); setUseAov(false); setErrors({});
  };
  const check = (pairs: [string, boolean, string, string][]): boolean => {
    const next: Record<string, string> = {};
    for (const [key, ok, own, generic] of pairs) if (!ok) next[key] = label(own, generic);
    setErrors(next);
    return Object.keys(next).length === 0;
  };
  const toOperation = (): void => { if (check([['guess', guesses.length === 0 || guess !== null, 'guessError', 'dtRequiredError']])) setStep('operation'); };
  const toMix = (): void => {
    if (check([
      ['size', size !== '', 'sizeError', 'dtRequiredError'],
      ['industry', industry !== '', 'industryError', 'dtRequiredError'],
      ['orders', readPositive(orders) !== null, 'ordersError', 'dtPositiveError'],
      ['labor', readPositive(labor) !== null, 'laborError', 'dtPositiveError'],
      ['hours', hours !== '', 'hoursError', 'dtRequiredError'],
      ['duration', duration !== '', 'durationError', 'dtRequiredError'],
      ['customHours', duration !== CUSTOM || readPositive(customHours) !== null, 'customDurationError', 'dtPositiveError'],
    ])) setStep('mix');
  };
  const toResults = (): void => {
    if (check([
      ['mix', mixIsWhole(mix), 'mixError', 'dtMixError'],
      ['aov', !useAov || readPositive(aovText) !== null, 'aovError', 'dtAovError'],
    ])) setStep('results');
  };

  const err = (k: string): ReactNode => (errors[k] ? <p className="fp-dtc__error" id={`${uid}-${k}-err`} role="alert">{errors[k]}</p> : null);
  const described = (k: string, help?: string): string | undefined => [help ? `${uid}-${k}-help` : '', errors[k] ? `${uid}-${k}-err` : ''].filter(Boolean).join(' ') || undefined;
  const select = (k: string, labelKey: string, labelFallback: string, value: string, set: (v: string) => void, options: { value: string; label: string }[], placeholderKey: string): JSX.Element => (
    <div className="fp-dtc__field">
      <label htmlFor={`${uid}-${k}`}>{label(labelKey, labelFallback)}</label>
      <select id={`${uid}-${k}`} value={value} onChange={(e) => set(e.target.value)} aria-invalid={errors[k] ? true : undefined} aria-describedby={described(k)}>
        <option value="" disabled>{label(placeholderKey, 'dtChoosePlaceholder')}</option>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {err(k)}
    </div>
  );
  const numberField = (k: string, labelKey: string, labelFallback: string, value: string, set: (v: string) => void, placeholderKey: string, helpKey?: string): JSX.Element => (
    <div className="fp-dtc__field">
      <label htmlFor={`${uid}-${k}`}>{label(labelKey, labelFallback)}</label>
      {helpKey && str(d[helpKey]) ? <p className="fp-dtc__help" id={`${uid}-${k}-help`}>{str(d[helpKey])}</p> : null}
      <input id={`${uid}-${k}`} type="text" inputMode="decimal" value={value} placeholder={str(d[placeholderKey]) || undefined} onChange={(e) => set(e.target.value)} aria-invalid={errors[k] ? true : undefined} aria-describedby={described(k, helpKey && str(d[helpKey]) ? helpKey : undefined)} />
      {err(k)}
    </div>
  );
  const labelled = (k: string): { value: string; label: string }[] => rows(d[k]).map((r, i) => ({ value: String(i), label: str(r.label) }));

  const stepIndex = { intro: 0, operation: 1, mix: 2, results: 3 }[step];
  const stepText = step === 'intro' ? label('introStepLabel', 'dtStepIntro') : step === 'results' ? label('resultsStepLabel', 'dtStepResults') : t('dtStepOf', { n: stepIndex, total: 2 });
  const nav = (back: (() => void) | null, next: () => void, nextLabel: string): JSX.Element => (
    <div className="fp-dtc__nav">
      {back ? <Button variant="quiet" onClick={() => { setErrors({}); back(); }}>{label('backLabel', 'dtBack')}</Button> : null}
      <Button onClick={next}>{nextLabel}</Button>
    </div>
  );
  const heading = (k: string): ReactNode => (str(d[k]) ? <h3 className="fp-dtc__title">{str(d[k])}</h3> : null);
  const para = (k: string, cls = 'fp-dtc__lede'): ReactNode => (str(d[k]) ? <p className={cls}>{str(d[k])}</p> : null);

  let body: ReactNode;
  if (step === 'intro') {
    body = (
      <>
        {heading('introQuestion')}
        {para('introLede')}
        {guesses.length > 0 ? (
          <fieldset className="fp-dtc__guesses">
            <legend>{label('guessLabel', 'dtGuessLabel')}</legend>
            <div className="fp-dtc__chips">
              {guesses.map((g) => (
                <Button key={g} variant="quiet" className="fp-dtc__chip" aria-pressed={guess === g} onClick={() => setGuess(g)}>{money(g)}</Button>
              ))}
            </div>
            {err('guess')}
          </fieldset>
        ) : null}
        {para('introNote', 'fp-dtc__note')}
        {nav(null, toOperation, label('startLabel', 'dtStart'))}
      </>
    );
  } else if (step === 'operation') {
    body = (
      <>
        {heading('operationHeading')}
        {para('operationLede')}
        <div className="fp-dtc__grid">
          {select('size', 'sizeLabel', 'dtSizeLabel', size, setSize, labelled('sizes'), 'sizePlaceholder')}
          {select('industry', 'industryLabel', 'dtIndustryLabel', industry, setIndustry, labelled('industries'), 'industryPlaceholder')}
          {numberField('orders', 'ordersLabel', 'dtOrdersLabel', orders, setOrders, 'ordersPlaceholder', 'ordersHelp')}
          {numberField('labor', 'laborLabel', 'dtLaborLabel', labor, setLabor, 'laborPlaceholder', 'laborHelp')}
          {select('hours', 'hoursLabel', 'dtHoursLabel', hours, setHours, labelled('hoursOptions'), 'hoursPlaceholder')}
          {select('duration', 'durationLabel', 'dtDurationLabel', duration, setDuration,
            [...labelled('durations'), ...(d.allowCustomDuration === true ? [{ value: CUSTOM, label: label('customLabel', 'dtCustom') }] : [])], 'durationPlaceholder')}
          {duration === CUSTOM ? numberField('customHours', 'customDurationLabel', 'dtCustomDurationLabel', customHours, setCustomHours, 'customDurationPlaceholder') : null}
        </div>
        {nav(() => setStep('intro'), toMix, label('continueLabel', 'dtContinue'))}
      </>
    );
  } else if (step === 'mix') {
    const ind = model.industries[Number(industry)];
    const aov = customAov ?? (ind ? weightedAov(ind, mix) : 0);
    const slider = (k: keyof OrderMix, labelKey: string, fallback: string): JSX.Element => (
      <div className="fp-dtc__slider">
        <label htmlFor={`${uid}-${k}`}>{label(labelKey, fallback)}</label>
        <input id={`${uid}-${k}`} type="range" min={1} max={100} step="any" value={mix[k]} onChange={(e) => setMix(rebalanceMix(mix, k, Number(e.target.value)))} aria-valuetext={`${Math.round(mix[k])}%`} />
        <output htmlFor={`${uid}-${k}`} className="fp-dtc__pill">{Math.round(mix[k])}%</output>
      </div>
    );
    body = (
      <>
        {heading('mixHeading')}
        {para('mixLede')}
        {slider('ecom', 'ecomLabel', 'dtEcomLabel')}
        {slider('retail', 'retailLabel', 'dtRetailLabel')}
        {slider('wholesale', 'wholesaleLabel', 'dtWholesaleLabel')}
        <p className="fp-dtc__total"><span>{label('totalLabel', 'dtTotalLabel')}</span> <strong>{Math.round(mix.ecom + mix.retail + mix.wholesale)}%</strong></p>
        {err('mix')}
        <div className="fp-dtc__aov" aria-live="polite">
          <p className="fp-calc__k">{label('aovLabel', 'dtAovLabel')}</p>
          <p className="fp-calc__v">{money(aov)}</p>
          <p className="fp-dtc__help">{useAov && customAov !== null ? label('aovCustomSource') : ind ? label('aovSource') : label('aovNoIndustry')}</p>
        </div>
        <div className="fp-dtc__field">
          <label htmlFor={`${uid}-aov`}>{label('actualAovLabel', 'dtActualAovLabel')}</label>
          <input id={`${uid}-aov`} type="text" inputMode="decimal" value={aovText} placeholder={str(d.actualAovPlaceholder) || undefined} onChange={(e) => setAovText(e.target.value)} aria-invalid={errors.aov ? true : undefined} aria-describedby={described('aov')} />
          <label className="fp-dtc__check"><input type="checkbox" checked={useAov} onChange={(e) => setUseAov(e.target.checked)} /> {label('useActualAovLabel', 'dtUseActualAovLabel')}</label>
          {para('actualAovNote', 'fp-dtc__help')}
          {err('aov')}
        </div>
        {nav(() => setStep('operation'), toResults, label('continueLabel', 'dtContinue'))}
      </>
    );
  } else {
    const r = computeDowntime(model, input);
    const level = r && r.level >= 0 ? str(rows(d.supportLevels)[r.level]?.label) : '';
    const fill = (text: string): string => text
      .replace(/\{guess\}/g, guess !== null ? money(guess) : '')
      .replace(/\{revenue\}/g, r ? money(r.revenue) : '')
      .replace(/\{level\}/g, level);
    const hoursText = (v: number): string => `${fmt.number(v, { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(v) ? 0 : 2 })}h`;
    body = r ? (
      <>
        {heading('resultsHeading')}
        {para('resultsLede')}
        {guess !== null ? <p className="fp-dtc__compare">{fill(label('comparisonText', 'dtComparison'))}</p> : null}
        <div className="fp-dtc__headline">
          <p className="fp-calc__k">{label('revenueLabel', 'dtRevenueLabel')}</p>
          <p className="fp-dtc__big">{money(r.revenue)}</p>
          {para('revenueNote', 'fp-dtc__help')}
        </div>
        <dl className="fp-dtc__stats">
          <div><dt>{label('delayedLabel', 'dtDelayedLabel')}</dt><dd>{fmt.number(Math.round(r.delayedOrders))}</dd></div>
          <div><dt>{label('laborCostLabel', 'dtLaborCostLabel')}</dt><dd>{money(r.laborCost)}</dd></div>
          <div><dt>{label('disruptionLabel', 'dtDisruptionLabel')}</dt><dd>{hoursText(r.disruptionHours)}</dd></div>
          <div><dt>{label('aovUsedLabel', 'dtAovUsedLabel')}</dt><dd>{money(r.aov)}</dd></div>
        </dl>
        {level ? (
          <div className="fp-dtc__level">
            <p className="fp-dtc__kicker">{label('sensitivityLabel', 'dtSensitivityLabel')}</p>
            <p className="fp-dtc__level-text">{fill(label('levelText', 'dtLevelText'))}</p>
            {para('sensitivityText', 'fp-dtc__help')}
            {str(d.ctaLabel) && str(d.ctaUrl) ? <CtaLink label={str(d.ctaLabel)} url={str(d.ctaUrl)} /> : null}
          </div>
        ) : null}
        {str(d.aboutText) ? (
          <div className="fp-dtc__about">
            {str(d.aboutHeading) ? <p className="fp-dtc__kicker">{str(d.aboutHeading)}</p> : null}
            <p>{str(d.aboutText)}</p>
          </div>
        ) : null}
        <div className="fp-dtc__nav"><Button onClick={reset}>{label('startOverLabel', 'dtStartOver')}</Button></div>
      </>
    ) : (
      <div className="fp-dtc__nav"><Button onClick={reset}>{label('startOverLabel', 'dtStartOver')}</Button></div>
    );
  }

  return (
    <section {...anchor} className={`cms-public-section fp-section fp-dtc${sx}`}>
      <div className="fp-shell">
        <div className="fp-dtc__head">
          <header className="fp-head">
            {str(d.eyebrow) ? <p className="fp-eyebrow">{str(d.eyebrow)}</p> : null}
            {str(d.heading) ? <SectionTitle id={headingSlug(stripHeadingEmphasis(str(d.heading)))} className="fp-head__title"><HeadingText text={str(d.heading)} /></SectionTitle> : null}
            {str(d.lede) ? <p className="fp-head__lede">{str(d.lede)}</p> : null}
          </header>
          <p className="fp-dtc__step" aria-live="polite">{stepText}</p>
        </div>
        <div className="fp-dtc__card">
          <progress className="fp-dtc__progress" max={100} value={[0, 33, 66, 100][stepIndex]} aria-label={stepText} />
          {body}
        </div>
      </div>
    </section>
  );
}
