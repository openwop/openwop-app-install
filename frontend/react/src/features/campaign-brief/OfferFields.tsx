/**
 * CMP-05 (ADR 1273) — the brief's offer: promise, price, bonuses, guarantee,
 * urgency and risk reversal.
 *
 * The editor holds the offer as one form value (`OfferForm`, all strings) beside its
 * other fields, so Save, the unsaved-changes check and the autosaved draft treat it
 * like any other field. `formToOffer` builds exactly what the server stores (same
 * trimming, same dropped empties, upper-case currency), so a saved offer reads as
 * unchanged. `sameOffer` compares with sorted keys: Postgres `jsonb` does not keep
 * key order, so a plain JSON comparison would call a saved offer unsaved.
 */
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { TextField, TextareaField } from '../../ui/Field.js';
import { PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import type { BriefOffer } from './campaignBriefClient.js';
import { isIsoCurrency, majorToMinor, minorToMajorString } from './budgetUnits.js';

/** The server's limits (backend `features/campaign-brief/offer.ts`). */
export const OFFER_TEXT_MAX = 1000;
export const OFFER_NAME_MAX = 160;
export const OFFER_BONUSES_MAX = 10;

export interface OfferForm {
  promise: string;
  price: string;
  currency: string;
  priceNote: string;
  bonuses: Array<{ name: string; value: string }>;
  guarantee: string;
  deadline: string;
  urgencyNote: string;
  riskReversal: string;
}

export function offerToForm(offer: BriefOffer | undefined): OfferForm {
  const currency = offer?.price?.currency ?? '';
  return {
    promise: offer?.promise ?? '',
    price: offer?.price ? minorToMajorString(offer.price.amountMinor, currency) : '',
    currency,
    priceNote: offer?.price?.note ?? '',
    bonuses: (offer?.bonuses ?? []).map((b) => ({ name: b.name, value: b.valueMinor !== undefined ? minorToMajorString(b.valueMinor, currency) : '' })),
    guarantee: offer?.guarantee ?? '',
    deadline: offer?.urgency?.deadline ?? '',
    urgencyNote: offer?.urgency?.note ?? '',
    riskReversal: offer?.riskReversal ?? '',
  };
}

const isAmount = (v: string): boolean => v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0;

/** The field errors the form would hit at the server, as i18n keys; empty = valid. */
export function offerFormErrors(f: OfferForm): { price?: string; currency?: string; bonuses: Array<string | undefined> } {
  const hasPrice = f.price.trim() !== '';
  const currency = f.currency.trim().toUpperCase();
  return {
    ...(hasPrice && !isAmount(f.price) ? { price: 'fieldOfferPriceInvalid' } : {}),
    ...(hasPrice && !isIsoCurrency(currency) ? { currency: 'fieldCurrencyInvalid' } : {}),
    bonuses: f.bonuses.map((b) => {
      if (b.value.trim() === '' || b.name.trim() === '') return undefined;
      if (!isAmount(b.value)) return 'fieldOfferPriceInvalid';
      return hasPrice ? undefined : 'fieldOfferBonusNeedsPrice';
    }),
  };
}

export function offerFormInvalid(f: OfferForm): boolean {
  const e = offerFormErrors(f);
  return !!e.price || !!e.currency || e.bonuses.some(Boolean);
}

/** What the server stores for this form (null = no offer). Assumes a valid form. */
export function formToOffer(f: OfferForm): BriefOffer | null {
  const currency = f.currency.trim().toUpperCase();
  const priceNote = f.priceNote.trim();
  const price = f.price.trim() !== '' ? { amountMinor: majorToMinor(f.price.trim(), currency), currency, ...(priceNote ? { note: priceNote } : {}) } : undefined;
  const bonuses = f.bonuses
    .filter((b) => b.name.trim() !== '')
    .map((b) => ({ name: b.name.trim(), ...(b.value.trim() !== '' ? { valueMinor: majorToMinor(b.value.trim(), currency) } : {}) }));
  const urgencyNote = f.urgencyNote.trim();
  const deadline = f.deadline.trim();
  const urgency = urgencyNote || deadline ? { note: urgencyNote, ...(deadline ? { deadline } : {}) } : undefined;
  const offer: BriefOffer = {
    promise: f.promise.trim(),
    ...(price ? { price } : {}),
    bonuses,
    guarantee: f.guarantee.trim(),
    ...(urgency ? { urgency } : {}),
    riskReversal: f.riskReversal.trim(),
  };
  const empty = !offer.promise && !offer.price && bonuses.length === 0 && !offer.guarantee && !offer.urgency && !offer.riskReversal;
  return empty ? null : offer;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Whether the form holds the stored offer, whatever order the store keeps keys in. */
export function sameOffer(f: OfferForm, stored: BriefOffer | undefined): boolean {
  return stable(formToOffer(f)) === stable(stored ?? null);
}

export function OfferFields({ value, onChange, disabled }: { value: OfferForm; onChange: (next: OfferForm) => void; disabled?: boolean }): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  const errors = offerFormErrors(value);
  const set = (patch: Partial<OfferForm>): void => onChange({ ...value, ...patch });
  const setBonus = (i: number, patch: Partial<OfferForm['bonuses'][number]>): void =>
    set({ bonuses: value.bonuses.map((b, j) => (j === i ? { ...b, ...patch } : b)) });
  return (
    <div className="u-mt-4" role="group" aria-labelledby="brief-offer-title">
      <h4 id="brief-offer-title" className="u-mt-0 u-mb-1">{t('offerTitle')}</h4>
      <p className="muted u-fs-13 u-mt-0">{t('offerHint')}</p>
      <TextareaField label={t('fieldOfferPromise')} help={t('fieldOfferPromiseHelp')} value={value.promise} rows={2} maxLength={OFFER_TEXT_MAX}
        disabled={disabled} onChange={(e) => set({ promise: e.target.value })} />
      <div className="u-flex u-gap-2 u-flex-wrap">
        <TextField label={t('fieldOfferPrice')} help={t('fieldOfferPriceHelp')} value={value.price} inputMode="decimal" disabled={disabled}
          error={errors.price ? t(errors.price) : undefined} onChange={(e) => set({ price: e.target.value })} />
        <TextField label={t('fieldOfferCurrency')} value={value.currency} maxLength={3} disabled={disabled}
          error={errors.currency ? t(errors.currency) : undefined} onChange={(e) => set({ currency: e.target.value })} />
        <TextField label={t('fieldOfferPriceNote')} help={t('fieldOfferPriceNoteHelp')} value={value.priceNote} maxLength={OFFER_NAME_MAX} disabled={disabled}
          onChange={(e) => set({ priceNote: e.target.value })} />
      </div>
      <fieldset className="u-border-0 u-p-0 u-m-0 u-mb-2">
        <legend className="u-fs-14 u-mb-1">{t('offerBonusesLabel')}</legend>
        {value.bonuses.length === 0 ? <p className="muted u-fs-13 u-mt-0">{t('offerNoBonuses')}</p> : null}
        {value.bonuses.map((b, i) => (
          <div key={i} className="u-flex u-gap-2 u-items-end u-flex-wrap">
            <TextField label={t('fieldOfferBonusName', { n: i + 1 })} value={b.name} maxLength={OFFER_NAME_MAX} disabled={disabled}
              onChange={(e) => setBonus(i, { name: e.target.value })} />
            <TextField label={t('fieldOfferBonusValue', { n: i + 1 })} help={i === 0 ? t('fieldOfferBonusValueHelp') : undefined} value={b.value} inputMode="decimal" disabled={disabled}
              error={errors.bonuses[i] ? t(errors.bonuses[i]!) : undefined} onChange={(e) => setBonus(i, { value: e.target.value })} />
            <Button variant="quiet" size="sm" disabled={disabled} aria-label={t('offerRemoveBonus', { n: i + 1 })}
              onClick={() => set({ bonuses: value.bonuses.filter((_, j) => j !== i) })}><TrashIcon size={14} /></Button>
          </div>
        ))}
        <Button variant="secondary" size="sm" disabled={disabled || value.bonuses.length >= OFFER_BONUSES_MAX}
          onClick={() => set({ bonuses: [...value.bonuses, { name: '', value: '' }] })}><PlusIcon size={14} /> {t('offerAddBonus')}</Button>
        {value.bonuses.length >= OFFER_BONUSES_MAX ? <p className="muted u-fs-13">{t('offerBonusesMax', { max: OFFER_BONUSES_MAX })}</p> : null}
      </fieldset>
      <TextareaField label={t('fieldOfferGuarantee')} value={value.guarantee} rows={2} maxLength={OFFER_TEXT_MAX} disabled={disabled}
        onChange={(e) => set({ guarantee: e.target.value })} />
      <div className="u-flex u-gap-2 u-flex-wrap">
        <TextField type="date" label={t('fieldOfferDeadline')} help={t('fieldOfferDeadlineHelp')} value={value.deadline} disabled={disabled}
          onChange={(e) => set({ deadline: e.target.value })} />
        <TextField label={t('fieldOfferUrgencyNote')} help={t('fieldOfferUrgencyNoteHelp')} value={value.urgencyNote} maxLength={OFFER_TEXT_MAX} disabled={disabled}
          onChange={(e) => set({ urgencyNote: e.target.value })} />
      </div>
      <TextareaField label={t('fieldOfferRiskReversal')} help={t('fieldOfferRiskReversalHelp')} value={value.riskReversal} rows={2} maxLength={OFFER_TEXT_MAX} disabled={disabled}
        onChange={(e) => set({ riskReversal: e.target.value })} />
    </div>
  );
}
