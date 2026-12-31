import { describe, expect, it } from 'vitest';
import { sanitizeSectionOverlay, validateSection } from '../src/features/cms/cmsService.js';
import { sectionHtml } from '../src/features/publishing/sectionHtml.js';
import { sectionMarkdown } from '../src/features/publishing/sectionMarkdown.js';

describe('ADR 1061 editorial content delivery', () => {
  it('bounds quotes and source labels and drops non-content', () => {
    const { data } = validateSection({ type: 'richText', data: { text: 'Body', quote: 'q', sources: ['A', '', 23, ...Array.from({ length: 3 }, () => 's '.repeat(60))] } });
    expect(data.sourceLabels).toHaveLength(4);
    // Sabotage: cut a list written under its older name.
    expect(() => validateSection({ type: 'richText', data: { text: 'Body', sources: Array.from({ length: 7 }, () => 'A') } })).toThrow(/`sources` has 7 items and holds at most 6/);
    expect(() => validateSection({ type: 'richText', data: { text: 'Body', quote: 'q '.repeat(121) } })).toThrow(/at most 240/);
    expect(() => validateSection({ type: 'richText', data: { text: 'Body', sources: ['s '.repeat(61)] } })).toThrow(/at most 120/);
    expect(data).not.toHaveProperty('sources');
    const withInlinePills = validateSection({
      type: 'richText', data: { text: 'Body', sources: true, sourceLabels: ['Named source'] },
    });
    expect(withInlinePills.data).toMatchObject({ sources: true, sourceLabels: ['Named source'] });
  });
  it('delivers the authored copy to humans, crawler HTML and Markdown without HTML injection', () => {
    const section = validateSection({ type: 'richText', data: { heading: 'What happened', lede: 'On Tuesday:', text: 'What to do next.', quote: 'Small teams <script>', sources: ['Fortune <img>'] } });
    const html = sectionHtml(section, { assetBase: 'https://example.test' });
    const md = sectionMarkdown(section, 'https://example.test');
    for (const text of ['On Tuesday:', 'What to do next.']) { expect(html).toContain(text); expect(md).toContain(text); }
    expect(html).toContain('&lt;script&gt;'); expect(html).toContain('Fortune &lt;img&gt;'); expect(html).not.toContain('<script>');
    expect(md).toContain('> Small teams <script>');
  });
  it('keeps a form reference only on its visual, validates its token, and never puts a loop into a translation', () => {
    const form = validateSection({ type: 'hero', data: { heading: 'Talk', visual: 'form', formId: 'form:existing', formHeading: 'Tell us', orgId: 'our-org', loop: true } });
    expect(form.data).toMatchObject({ visual: 'form', formId: 'form:existing', formHeading: 'Tell us' });
    expect(form.data).not.toHaveProperty('loop');
    expect(sectionHtml(form, { assetBase: '' })).toContain('<h2 id="tell-us">Tell us</h2>');
    expect(sectionMarkdown(form, '')).toContain('### Tell us');
    expect(validateSection({ type: 'hero', data: { heading: 'Talk', visual: 'form', formId: 'https://evil' } }).data).not.toHaveProperty('formId');
    expect(validateSection({ type: 'hero', data: { heading: 'Talk', visual: 'none', formId: 'form:existing' } }).data).not.toHaveProperty('formId');
    expect(validateSection({ type: 'hero', data: { heading: 'Run', visual: 'run', loop: true } }).data.loop).toBe(true);
    expect(sanitizeSectionOverlay('hero', { visual: 'run', loop: true })).not.toHaveProperty('loop');
  });
  it('places the CTA fine print after its safe link in both export formats', () => {
    const section = validateSection({ type: 'cta', data: { label: 'Talk', url: '/talk', note: 'No obligation.' } });
    const html = sectionHtml(section, { assetBase: '' })!;
    const md = sectionMarkdown(section, '')!;
    expect(html.indexOf('No obligation.')).toBeGreaterThan(html.indexOf('href="/talk"'));
    expect(md.indexOf('No obligation.')).toBeGreaterThan(md.indexOf('[Talk](/talk)'));
    // ADR 1062 owns the shared CTA limit after its independent merge.
    const note = 'Note '.repeat(47) + 'Read.'; //240 characters, ordinary content rather than a secret-shaped run
    expect(validateSection({ type: 'cta', data: { label: 'Talk', url: '/talk', align: 'split', note } }).data).toMatchObject({ align: 'split', note });
    expect(() => validateSection({ type: 'cta', data: { label: 'Talk', url: '/talk', note: note + 'x' } })).toThrow(/at most 240/);
  });
});
