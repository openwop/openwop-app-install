/**
 * Campaign Studio LIF-14 (part) — what an AI-drafted email sequence planned for one
 * of its emails, kept on the draft campaign it became.
 *
 * The channel generator drafts, per email: three subject lines, preview text, a call
 * to action and a delay in days. Publishing the draft made one template and one draft
 * campaign per email and kept only the first subject line and the body. The delay,
 * the other subject lines, the preview text and the call to action were dropped, so
 * a three-email sequence arrived as three unrelated drafts.
 *
 * This is a record of the plan, read by the email page. It schedules nothing: every
 * send is still started by a person, through the same review gate.
 */

export const SEQUENCE_MAX_DELAY_DAYS = 365;
export const SEQUENCE_MAX_SUBJECT_LINES = 6;
/** A subject longer than this is a paragraph the model put in the wrong field. */
export const SEQUENCE_SUBJECT_MAX = 200;
export const SEQUENCE_PREVIEW_MAX = 300;
export const SEQUENCE_CTA_MAX = 120;

export interface CampaignSequenceStep {
  /** This email's place in the drafted sequence, from 1. */
  position: number;
  /** How many emails the sequence had when it was published. */
  of: number;
  /** Days after the previous email (after the trigger, for the first). Absent when
   *  the draft gave none, or gave something that is not a whole number of days. */
  delayDays?: number;
  /** Every subject line drafted for this email, in the draft's order, the one the
   *  template was given included: the page offers the others, and choosing one must
   *  not lose the first. Repeats are kept once. */
  subjectLines?: string[];
  previewText?: string;
  ctaText?: string;
}

const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : undefined;
};

/**
 * The plan for one drafted email.
 *
 * A value the draft got wrong is left out, never repaired: a delay of 2.5 or −1 or
 * 4000 days is not rounded or clamped into a plan nobody wrote.
 */
export function sequenceStepOf(email: Record<string, unknown>, position: number, of: number): CampaignSequenceStep {
  const d = email.sendDelayDays;
  const delayDays = typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= SEQUENCE_MAX_DELAY_DAYS ? d : undefined;
  const seen = new Set<string>();
  const subjectLines: string[] = [];
  for (const raw of Array.isArray(email.subjectLines) ? email.subjectLines : []) {
    const s = text(raw, SEQUENCE_SUBJECT_MAX);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    subjectLines.push(s);
    if (subjectLines.length >= SEQUENCE_MAX_SUBJECT_LINES) break;
  }
  const previewText = text(email.previewText, SEQUENCE_PREVIEW_MAX);
  const ctaText = text(email.ctaText, SEQUENCE_CTA_MAX);
  return {
    position, of,
    ...(delayDays !== undefined ? { delayDays } : {}),
    ...(subjectLines.length > 0 ? { subjectLines } : {}),
    ...(previewText ? { previewText } : {}),
    ...(ctaText ? { ctaText } : {}),
  };
}
