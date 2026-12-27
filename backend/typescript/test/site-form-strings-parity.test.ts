/**
 * ADR 0295 correction 2026-12-15 — the form on a workspace's custom domain is
 * rendered by the server, so its words cannot come from the SPA's i18n bundle. This
 * holds the two catalogs to one wording, in every shipped locale: a visitor must
 * not read a different error because of the hostname.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SITE_FORM_LOCALES, SITE_FORM_STRINGS, siteFormBundle, type SiteFormKey } from '../src/features/forms/siteFormStrings.js';

const FE = join(__dirname, '../../../frontend/react/src');
const FILE = { forms: 'features/forms/i18n', runs: 'runs/i18n' } as const;
/** Server key → the SPA catalog key that says the same thing. */
const SAME: Partial<Record<SiteFormKey, readonly [keyof typeof FILE, string]>> = {
  successDefault: ['forms', 'fillSuccessDefault'],
  submitAnother: ['forms', 'fillSubmitAnother'],
  endingContinue: ['forms', 'fillEndingContinue'],
  submit: ['forms', 'fillSubmit'],
  selectPlaceholder: ['forms', 'fillSelectPlaceholder'],
  unavailable: ['forms', 'fillUnavailable'],
  loadFailed: ['forms', 'fillLoadFailed'],
  errorGeneric: ['forms', 'fillErrorGeneric'],
  errorCapacity: ['forms', 'fillErrorCapacity'],
  errorTooLarge: ['forms', 'fillErrorTooLarge'],
  errorRejected: ['forms', 'fillErrorRejected'],
  summaryOne: ['forms', 'fillErrorSummaryTitle_one'],
  summaryMany: ['forms', 'fillErrorSummaryTitle_other'],
  errRequired: ['runs', 'errRequired'],
  errMin: ['runs', 'errMin'],
  errMax: ['runs', 'errMax'],
  errStep: ['runs', 'errStep'],
  errNumber: ['runs', 'errNumber'],
  errTooLong: ['runs', 'errTooLong'],
  errEnum: ['runs', 'errEnum'],
  errEmail: ['runs', 'errEmail'],
  errPhone: ['runs', 'errPhone'],
  errDate: ['runs', 'errDate'],
  errConsentChanged: ['runs', 'errConsentChanged'],
};
/** The "used only when" notes exist only where no script can hide the question,
 *  and the skipped-step refusal (ADR 0558) only where no script can hide the step. */
const SERVER_ONLY: SiteFormKey[] = ['whenTruthy', 'whenFalsy', 'whenEquals', 'whenNotEquals', 'whenContains', 'errStepSkipped'];

describe('server-rendered form copy', () => {
  it('every key is either shared with the SPA or declared server-only', () => {
    expect([...Object.keys(SAME), ...SERVER_ONLY].sort()).toEqual(Object.keys(SITE_FORM_STRINGS).sort());
  });

  for (const locale of SITE_FORM_LOCALES) {
    it(`says what the SPA form says (${locale})`, () => {
      for (const [key, pair] of Object.entries(SAME)) {
        const [ns, name] = pair;
        const source = readFileSync(join(FE, FILE[ns], `${locale}.ts`), 'utf8');
        const theirs = new RegExp(`\\n\\s*${name}: '([^']*)'`).exec(source)?.[1];
        expect(theirs, `${ns}:${name} (${locale})`).toBeTruthy();
        expect(SITE_FORM_STRINGS[key as SiteFormKey][locale], key).toBe(theirs);
      }
    });
  }

  it('follows the page locale by family, and never expands a placeholder inside an author\'s label', () => {
    expect(siteFormBundle('fr-CA')('submit')).toBe('Envoyer');
    expect(siteFormBundle('de')('submit')).toBe('Submit');
    expect(siteFormBundle('en')('whenEquals', { label: '{{value}}', value: 'x' })).toBe('Used only when “{{value}}” is “x”.');
  });
});
