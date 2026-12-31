import { localeLabel } from '../contentLocale.js';
import { describe, it, expect } from 'vitest';
import { CmsApiError, cmsErrorInfo } from '../cmsClient.js';
import { messages as en } from '../i18n/en.js';
import { messages as es } from '../i18n/es.js';
import { messages as fr } from '../i18n/fr.js';
import { messages as ptBR } from '../i18n/pt-BR.js';

/**
 * CMS-UX-1 (found live on prod 2026-11-14 while attempting CT-1112-17). With the
 * approval gate on, editing a shared section a published page uses is refused 409.
 * The server's English message names the page and the remedy, but a Spanish editor
 * received the generic "La solicitud entra en conflicto…", because the error
 * envelope localizes `message` per code. `cmsErrorInfo` now rebuilds the message
 * from `details`, so it reaches the editor in their language.
 */
const gate = (details: Record<string, unknown>): CmsApiError =>
  new CmsApiError('La solicitud entra en conflicto con el estado actual del recurso.', 'conflict', 409, { gate: 'cms-approval-gate', ...details });

describe('cmsErrorInfo — the approval-gate refusal', () => {
  it('names the live page from the payload prod returned for a shared-section edit', () => {
    const e = gate({ sharedSectionId: 'shsec:x', pages: [{ pageId: 'page:1', title: 'Build schedule', slug: 'build', status: 'published' }], locale: 'es' });
    expect(cmsErrorInfo(e)).toEqual({ key: 'errGateLive', options: { pages: '“Build schedule”' } });
  });

  it('splits live pages from pages under review, as the server does', () => {
    const pages = [{ title: 'A', status: 'published' }, { title: 'B', status: 'in_review' }, { title: 'C', status: 'published' }];
    expect(cmsErrorInfo(gate({ pages }))).toEqual({ key: 'errGateLiveAndReview', options: { live: '“A”, “C”', reviewing: '“B”' } });
    expect(cmsErrorInfo(gate({ pages: [{ title: 'B', status: 'in_review' }] }))).toEqual({ key: 'errGateReview', options: { pages: '“B”' } });
  });

  it('a live page edited in place, and any other gate refusal, still get a specific message', () => {
    expect(cmsErrorInfo(gate({ pageId: 'page:1', status: 'published' }))).toEqual({ key: 'errGatePageLive' });
    expect(cmsErrorInfo(gate({ reason: 'unreviewed_snapshot' }))).toEqual({ key: 'errGateApproval' });
  });

  it('leaves other conflicts on their own message', () => {
    expect(cmsErrorInfo(new CmsApiError('stale', 'conflict', 409, { reason: 'version_conflict' }))).toBeNull();
  });

  it('a save of search settings that changed meanwhile says so', () => {
    expect(cmsErrorInfo(new CmsApiError('stale', 'conflict', 409, { reason: 'stale_write' }))).toEqual({ key: 'errSeoChanged' });
  });

  // ADR 1377 item 27. Sabotage: count a picture as a note; drop the `too_many` case.
  it('a picture without words, and a list with too many items, say what to do', () => {
    const refused = (details: Record<string, unknown>): CmsApiError => new CmsApiError('raw', 'validation_error', 400, details);
    const picture = { rule: 'todo', name: 'Opening', words: true };
    expect(cmsErrorInfo(refused({ reason: 'publish_blocked', blockers: [picture] }))).toEqual({ key: 'errPictureWords', options: { places: '“Opening”' } });
    expect(cmsErrorInfo(refused({ reason: 'publish_blocked', blockers: [picture, { rule: 'todo', name: 'Prices' }] }))).toEqual({ key: 'errPublishBlockedAt', options: { places: '“Prices”' } });
    expect(cmsErrorInfo(refused({ reason: 'too_many', field: 'items', count: 33, max: 20 }))).toEqual({ key: 'errTooManyItems', options: { count: 33, max: 20 } });
  });

  // ADR 1377 item 27. Sabotage: drop the `too_long` case; count items from 0; forget the language.
  it('what is over a limit is named by its section, its item and its language, and by how much', () => {
    const says = (details: Record<string, unknown>): unknown => cmsErrorInfo(new CmsApiError('raw', 'validation_error', 400, details));
    const plan = { reason: 'too_long', field: 'sections[1].plans[1].blurb', path: 'plans/1/blurb', section: 'Our prices', length: 901, max: 400 };
    expect(says(plan)).toEqual({ key: 'errTextTooLongItem', options: { section: 'Our prices', item: 2, length: 901, max: 400, over: 501 } });
    expect(says({ ...plan, path: 'heading', locale: 'es' })).toEqual({ key: 'errTextTooLongIn', options: { section: expect.stringMatching(/^Our prices \(.+\)$/), length: 901, max: 400, over: 501 } });
    expect(says({ reason: 'too_long', field: 'title', length: 161, max: 160 })).toEqual({ key: 'saveTitleTooLong', options: { max: 160 } });
    expect(says({ reason: 'too_long', field: 'name', length: 161, max: 160 })).toEqual({ key: 'errTextTooLong', options: { length: 161, max: 160, over: 1 } });
    expect(says({ reason: 'too_many', field: 'sections[0].items', path: 'items', section: 'Questions', count: 33, max: 20 })).toEqual({ key: 'errTooManyItemsIn', options: { section: 'Questions', count: 33, max: 20 } });
    expect(says({ reason: 'too_many', field: 'sections[0].plans[2].features', path: 'plans/2/features', section: 'Prices', count: 9, max: 8 })).toEqual({ key: 'errTooManyItemsItem', options: { section: 'Prices', item: 3, count: 9, max: 8 } });
    expect(says({ reason: 'too_many', field: 'sections', count: 51, max: 50 })).toEqual({ key: 'errTooManySections', options: { count: 51, max: 50 } });
  });

  it('a language that would show unfinished pages is refused with their names', () => {
    const e = new CmsApiError('raw', 'validation_error', 422, { reason: 'publish_blocked', pages: [{ title: 'Prices', slug: 'prices' }, { title: 'About', slug: 'about' }], blockers: [{ rule: 'todo', name: 'Offer', locale: 'pt' }] });
    expect(cmsErrorInfo(e)).toEqual({ key: 'errLanguageNotReady', options: { pages: '“Prices”, “About”', languages: localeLabel('pt') } });
  });

  // Sabotage: send everybody to the page editor; name the page that only shows the shared section as one to edit.
  it('text that sits in a shared section is looked for there, not on the page that shows it', () => {
    const says = (pages: unknown[], blockers: unknown[]): unknown => cmsErrorInfo(new CmsApiError('raw', 'validation_error', 422, { reason: 'publish_blocked', pages, blockers }));
    const inShared = { rule: 'todo', name: 'Footer', locale: 'pt', sharedSectionId: '<redacted:high-entropy>' };
    const shows = { title: 'Prices', slug: 'prices', onlyShared: true };
    const options = { pages: '“Prices”', languages: localeLabel('pt'), shared: '“Footer”' };
    expect(says([shows], [inShared, inShared])).toEqual({ key: 'errLanguageNotReadyShared', options });
    expect(says([shows, { title: 'About', slug: 'about' }], [inShared, { rule: 'todo', name: 'Offer', locale: 'pt' }]))
      .toEqual({ key: 'errLanguageNotReadyBoth', options: { ...options, pages: '“Prices”, “About”', own: '“About”' } });
  });

  it('every locale has the keys, with the same placeholders', () => {
    const keys = { errGateLive: ['pages'], errGateReview: ['pages'], errGateLiveAndReview: ['live', 'reviewing'], errGatePageLive: [], errGateApproval: [], errSeoChanged: [], errLanguageNotReady: ['languages', 'pages'], errLanguageNotReadyShared: ['languages', 'pages', 'shared'], errLanguageNotReadyBoth: ['languages', 'own', 'pages', 'shared'], localeWithheldAlsoToast: ['also', 'language'], errPictureWords: ['places'], errTooManyItems: ['count', 'max'], errTooManyItemsIn: ['count', 'max', 'section'], errTooManyItemsItem: ['count', 'item', 'max', 'section'], errTooManySections: ['count', 'max'], errTextTooLong: ['length', 'max', 'over'], errTextTooLongIn: ['length', 'max', 'over', 'section'], errTextTooLongItem: ['item', 'length', 'max', 'over', 'section'], sharedNameTooLong: ['max'], scheduleSetBlocked: ['at', 'what'] } as const;
    for (const [locale, table] of Object.entries({ en, es, fr, 'pt-BR': ptBR }) as Array<[string, Record<string, string>]>) {
      for (const [key, vars] of Object.entries(keys)) {
        const text = table[key];
        expect(typeof text, `${locale}.${key}`).toBe('string');
        expect([...text!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort(), `${locale}.${key}`).toEqual([...vars].sort());
      }
    }
  });
});
