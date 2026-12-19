/**
 * Campaign Studio FRM-01 — the client mirrors of the server's phone and date rules
 * (`formsService.isPhoneShaped` / `isCalendarDate`). Shape only: no country rules.
 *
 * Dependency-free on purpose: `backend/typescript/test/form-phone-date-fields.test.ts`
 * imports this file and runs one case table through both sides, so the two cannot
 * drift (the `cms/pageTitleRule.ts` precedent).
 */
export function isPhoneShaped(v: string): boolean {
  const s = v.trim();
  if (!/^\+?[0-9 ().-]{1,32}$/.test(s)) return false;
  const digits = s.replace(/[^0-9]/g, '').length;
  return digits >= 5 && digits <= 15;
}

export function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  dt.setUTCFullYear(y);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
