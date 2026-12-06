/**
 * #6238 — the /privacy tab names the page, not only the product.
 *
 * The built-in page set its <h1> but never document.title, so the browser tab
 * showed only the product name (reported by an adopter's acceptance test).
 * Red when the effect is removed; the cleanup restores the previous title.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import i18n from '../i18n/index.js';
import { brand } from '../brand/brand.js';

vi.mock('../client/useDemoMode.js', () => ({ useDemoModeStatus: () => 'unresolved' }));
vi.mock('../features/site/useVisitorConsent.js', () => ({
  useVisitorConsent: () => ({ decision: 'unknown', regime: undefined, choice: null }),
}));

afterEach(cleanup);

describe('privacy page document title', () => {
  it('sets a localized page title and restores the previous one on leave', async () => {
    const { PrivacyPage } = await import('../PrivacyPage.js');
    document.title = 'Before';
    const view = render(<PrivacyPage />);
    expect(document.title).toBe(`${i18n.t('chrome:privacyTitle')} — ${brand.productName}`);
    expect(document.title).not.toBe(brand.productName);
    view.unmount();
    expect(document.title).toBe('Before');
  });
});
