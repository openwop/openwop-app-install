/**
 * Campaign Studio FRM-05 / CRM-01 — a contact a form creates says where it came from.
 *
 * Unit cases on the pure `leadSourceOf`. The real-app case (a public submit makes a
 * contact carrying its source, and a later submit does not rewrite it) is in
 * `forms-route.test.ts`.
 *
 * Sabotage (formsSubmissionSink.ts), one at a time: returning the raw `utm_source`
 * reds 2; using the whole referrer URL reds 3; skipping the form fallback reds 4;
 * not passing `leadSource` to `createContact` reds the `forms-route` case.
 */
import { describe, expect, it } from 'vitest';
import { leadSourceOf } from '../src/features/crm/formsSubmissionSink.js';

const FORM = { title: 'Spring offer' };

describe('leadSourceOf', () => {
  it('1. tags first: source, with the medium when there is one', () => {
    expect(leadSourceOf(FORM, { utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring' }, referrer: 'https://example.org/x' })).toBe('google / cpc');
    expect(leadSourceOf(FORM, { utm: { utm_source: 'newsletter' } })).toBe('newsletter');
  });

  it('2. a tag is cleaned and bounded: markup and control characters never reach the contact', () => {
    expect(leadSourceOf(FORM, { utm: { utm_source: '<script>alert(1)</script>', utm_medium: 'a\u0000b\nc' } })).toBe('script alert 1 script / a b c');
    const long = leadSourceOf(FORM, { utm: { utm_source: 'word '.repeat(40), utm_medium: 'other '.repeat(40) } });
    expect(long.length).toBeLessThanOrEqual(100); // the contact field's own limit
    expect(leadSourceOf(FORM, { utm: { utm_source: '<<>>' }, referrer: 'https://www.example.org/' })).toBe('example.org'); // nothing left: fall through
  });

  it('3. then the referring site: its host only, never the path or query', () => {
    expect(leadSourceOf(FORM, { referrer: 'https://www.Example.org/search?q=private+words&token=abc123' })).toBe('example.org');
    expect(leadSourceOf(FORM, { referrer: 'javascript:alert(1)' })).toBe('Form: Spring offer');
    expect(leadSourceOf(FORM, { referrer: 'not a url' })).toBe('Form: Spring offer');
  });

  it('4. then the form itself, so a form contact always has a source', () => {
    expect(leadSourceOf(FORM, {})).toBe('Form: Spring offer');
    expect(leadSourceOf(FORM, undefined)).toBe('Form: Spring offer');
    expect(leadSourceOf({ title: '' }, {})).toBe('Form');
  });
});
