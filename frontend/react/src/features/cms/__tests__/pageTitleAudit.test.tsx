/**
 * ADR 1244 audit — which public section types show a stored `heading` when that
 * section is the page title. The rule picks the first section whose
 * `data.heading` is set; a type that stores one but does not show it would leave
 * the page with no visible <h1>. Each type is rendered with only a heading (the
 * thinnest content an author can save), and the result is pinned, so a type that
 * starts or stops showing its heading is a deliberate change. The rule must
 * agree: it picks a heading-only section exactly when that section shows it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection } from '../SectionRenderer.js';
import { SECTION_TYPES, type Section } from '../cmsClient.js';
import { pageTitleSectionIndex } from '../pageTitleRule.js';

afterEach(() => { cleanup(); });

function shown(type: Section['type']): string {
  const { container } = render(
    <MemoryRouter>
      <RenderSection section={{ sectionId: 's', type, data: { heading: 'Audit heading' } }} mode="public" pageTitle />
    </MemoryRouter>,
  );
  const h1 = container.querySelector('h1');
  if (h1?.textContent === 'Audit heading') return 'h1';
  return container.textContent?.includes('Audit heading') ? 'text' : 'none';
}

describe('ADR 1244 audit — a stored heading is shown as the page <h1>', () => {
  it('per type', () => {
    const got = Object.fromEntries(SECTION_TYPES.filter((t) => t !== 'hero').map((t) => [t, shown(t)]));
    expect(got).toMatchInlineSnapshot(`
      {
        "allowanceGap": "h1",
        "columns": "h1",
        "conversation": "h1",
        "cta": "h1",
        "dateCalc": "h1",
        "decisionTree": "h1",
        "downtimeCalc": "h1",
        "embed": "h1",
        "entityDetail": "h1",
        "entityList": "h1",
        "faq": "none",
        "featureIndex": "h1",
        "films": "h1",
        "form": "none",
        "image": "h1",
        "marginCalc": "h1",
        "partyViews": "h1",
        "pricing": "h1",
        "productGrid": "h1",
        "quotes": "none",
        "richText": "h1",
        "scheduleSim": "h1",
        "stageChart": "h1",
        "statusTable": "h1",
        "video": "h1",
      }
    `);
  });

  it('the rule picks a heading-only section exactly when it shows the heading', () => {
    for (const t of SECTION_TYPES.filter((x) => x !== 'hero')) {
      const picked = pageTitleSectionIndex([{ type: t, data: { heading: 'Audit heading' } }]) === 0;
      expect(picked, t).toBe(shown(t) === 'h1');
    }
  });
});
