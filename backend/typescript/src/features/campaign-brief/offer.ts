/**
 * CMP-05 (ADR 1273) — the campaign's offer: promise, price, bonuses, guarantee,
 * urgency and risk reversal.
 *
 * One module for the three things the offer needs:
 *  - `sanitizeOffer`: the closed-world write. Unknown keys are dropped; text over its
 *    limit is a typed 400 naming the field, never cut silently (the CC-BRIEF-2 rule
 *    for messaging); money is whole minor units in an ISO 4217 currency.
 *  - `presentOffer`: money as exact decimal strings in major units, for the agent's
 *    `get-brief` read and the prompt (no floating-point division).
 *  - `offerSection`: the "## Offer" block of the campaign context. Every generator
 *    (kernel, channels, angles, copy bank) reads that context, so they all see the
 *    same offer, and the block tells them to state only these terms.
 */
import { OpenwopError } from '../../types.js';
import { cleanContent } from '../../host/boundedStrings.js';
import { strictCurrencyExponent } from '../../host/currencyUnits.js';
import type { BriefOffer } from './types.js';

export const OFFER_TEXT_MAX = 1000;
export const OFFER_NAME_MAX = 160;
export const OFFER_BONUSES_MAX = 10;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function tooLong(field: string, length: number, max: number): never {
  throw new OpenwopError('validation_error', `offer.${field} is ${length} characters; the limit is ${max}.`, 400,
    { field: `offer.${field}`, reason: 'too_long', max, length });
}

function text(raw: unknown, field: string, max = OFFER_TEXT_MAX): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new OpenwopError('validation_error', `offer.${field} must be text.`, 400, { field: `offer.${field}` });
  const v = raw.trim();
  if (v.length > max) tooLong(field, v.length, max);
  return cleanContent(v, max, `offer.${field}`);
}

function minor(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new OpenwopError('validation_error', `offer.${field} must be a whole number of minor units (cents), 0 or more.`, 400, { field: `offer.${field}` });
  }
  return raw;
}

/** A real calendar date, YYYY-MM-DD. */
function calendarDate(raw: unknown): string {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new OpenwopError('validation_error', 'offer.urgency.deadline must be a date as YYYY-MM-DD.', 400, { field: 'offer.urgency.deadline' });
  }
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw new OpenwopError('validation_error', 'offer.urgency.deadline is not a real date.', 400, { field: 'offer.urgency.deadline' });
  }
  return raw;
}

/**
 * The stored offer, or `undefined` to clear it (`null`, or an offer with nothing in
 * it). A malformed field is a typed 400 that names it; the brief is not written.
 */
export function sanitizeOffer(raw: unknown): BriefOffer | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (!isObj(raw)) throw new OpenwopError('validation_error', 'offer must be an object.', 400, { field: 'offer' });

  let price: BriefOffer['price'];
  if (raw.price !== undefined && raw.price !== null) {
    if (!isObj(raw.price)) throw new OpenwopError('validation_error', 'offer.price must be an object.', 400, { field: 'offer.price' });
    const currency = typeof raw.price.currency === 'string' ? raw.price.currency.trim().toUpperCase() : '';
    if (strictCurrencyExponent(currency) === null) {
      throw new OpenwopError('validation_error', 'offer.price.currency must be an ISO 4217 code this host knows (for example USD).', 400, { field: 'offer.price.currency' });
    }
    const note = text(raw.price.note, 'price.note', OFFER_NAME_MAX);
    price = { amountMinor: minor(raw.price.amountMinor, 'price.amountMinor'), currency, ...(note ? { note } : {}) };
  }

  const bonusesRaw = raw.bonuses === undefined || raw.bonuses === null ? [] : raw.bonuses;
  if (!Array.isArray(bonusesRaw)) throw new OpenwopError('validation_error', 'offer.bonuses must be a list.', 400, { field: 'offer.bonuses' });
  if (bonusesRaw.length > OFFER_BONUSES_MAX) {
    throw new OpenwopError('validation_error', `offer.bonuses holds at most ${OFFER_BONUSES_MAX}.`, 400, { field: 'offer.bonuses', reason: 'too_many', max: OFFER_BONUSES_MAX });
  }
  const bonuses: BriefOffer['bonuses'] = [];
  bonusesRaw.forEach((b, i) => {
    if (!isObj(b)) throw new OpenwopError('validation_error', `offer.bonuses[${i}] must be an object.`, 400, { field: `offer.bonuses[${i}]` });
    const name = text(b.name, `bonuses[${i}].name`, OFFER_NAME_MAX);
    if (!name) return; // an empty row in the editor is not a bonus
    if (b.valueMinor !== undefined && b.valueMinor !== null && !price) {
      throw new OpenwopError('validation_error', 'A bonus value needs the offer\'s price currency: set a price first.', 400, { field: `offer.bonuses[${i}].valueMinor` });
    }
    bonuses.push({ name, ...(b.valueMinor !== undefined && b.valueMinor !== null ? { valueMinor: minor(b.valueMinor, `bonuses[${i}].valueMinor`) } : {}) });
  });

  let urgency: BriefOffer['urgency'];
  if (raw.urgency !== undefined && raw.urgency !== null) {
    if (!isObj(raw.urgency)) throw new OpenwopError('validation_error', 'offer.urgency must be an object.', 400, { field: 'offer.urgency' });
    const note = text(raw.urgency.note, 'urgency.note');
    const deadline = raw.urgency.deadline === undefined || raw.urgency.deadline === null || raw.urgency.deadline === '' ? undefined : calendarDate(raw.urgency.deadline);
    if (note || deadline) urgency = { note, ...(deadline ? { deadline } : {}) };
  }

  const offer: BriefOffer = {
    promise: text(raw.promise, 'promise'),
    ...(price ? { price } : {}),
    bonuses,
    guarantee: text(raw.guarantee, 'guarantee'),
    ...(urgency ? { urgency } : {}),
    riskReversal: text(raw.riskReversal, 'riskReversal'),
  };
  const empty = !offer.promise && !offer.price && offer.bonuses.length === 0 && !offer.guarantee && !offer.urgency && !offer.riskReversal;
  return empty ? undefined : offer;
}

/** `minor` as an exact decimal string in major units, or null when it cannot be shown. */
export function majorString(minorUnits: number, currency: string): string | null {
  const exponent = strictCurrencyExponent(currency);
  if (exponent === null || !Number.isSafeInteger(minorUnits) || minorUnits < 0) return null;
  const digits = String(minorUnits).padStart(exponent + 1, '0');
  return exponent === 0 ? digits : `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}

/** The offer for a model to read: money as major-unit decimal strings beside the stored minor units. */
export function presentOffer(offer: BriefOffer | undefined): Record<string, unknown> | null {
  if (!offer) return null;
  const currency = offer.price?.currency;
  return {
    ...offer,
    pricePresentation: offer.price ? { currency: offer.price.currency, major: majorString(offer.price.amountMinor, offer.price.currency) } : null,
    bonusValuePresentation: offer.bonuses.map((b) => (b.valueMinor !== undefined && currency ? majorString(b.valueMinor, currency) : null)),
  };
}

/** The "## Offer" block of the campaign context; '' when there is no offer. */
export function offerSection(offer: BriefOffer | undefined): string {
  if (!offer) return '';
  const lines: string[] = ['## Offer'];
  if (offer.promise) lines.push(`Promise: ${offer.promise}`);
  if (offer.price) {
    const major = majorString(offer.price.amountMinor, offer.price.currency);
    if (major !== null) lines.push(`Price: ${major} ${offer.price.currency}${offer.price.note ? ` (${offer.price.note})` : ''}`);
  }
  if (offer.bonuses.length > 0) {
    const cur = offer.price?.currency;
    lines.push('Bonuses:');
    for (const b of offer.bonuses) {
      const value = b.valueMinor !== undefined && cur ? majorString(b.valueMinor, cur) : null;
      lines.push(`- ${b.name}${value !== null ? ` (value ${value} ${cur})` : ''}`);
    }
  }
  if (offer.guarantee) lines.push(`Guarantee: ${offer.guarantee}`);
  if (offer.urgency) {
    const u = offer.urgency;
    lines.push(`Urgency: ${[u.deadline ? `ends ${u.deadline}` : '', u.note].filter(Boolean).join(' — ')}`);
  }
  if (offer.riskReversal) lines.push(`Risk reversal: ${offer.riskReversal}`);
  if (lines.length === 1) return '';
  lines.push('State only these offer terms. Never invent or change a price, discount, bonus, guarantee, deadline or scarcity claim; leave out any term not listed here.');
  return lines.join('\n');
}
