import type { TFunction } from 'i18next';
import type { Section, SectionType } from './cmsClient.js';

/**
 * What a section added from the picker starts with: its finished shape, each part
 * holding a `[TODO: …]` note that says what to write there. The marker is the one
 * that stops a page going live, so a note can never reach a reader, and a quote is
 * asked for and never made up. The hero takes no stock artwork, and questions and
 * quotes sit on a band, which is what gives them space from the sections around them. A type whose content lives elsewhere (a picture, a
 * form, a list of records) still starts empty.
 */
export function starterSection(type: SectionType, t: TFunction<'cms'>): Section {
  const three = <T,>(make: (n: number) => T): T[] => [1, 2, 3].map(make);
  const data: Partial<Record<SectionType, () => Record<string, unknown>>> = {
    hero: () => ({ heading: t('starterHeroHeading'), subheading: t('starterHeroLead'), ctaLabel: t('starterButton'), visual: 'none' }),
    richText: () => ({ heading: t('starterHeading'), text: t('starterText') }),
    cta: () => ({ heading: t('starterCtaHeading'), label: t('starterButton'), url: '' }),
    columns: () => ({ heading: t('starterHeading'), columns: three((n) => ({ title: t('starterPoint', { n }), text: t('starterPointText') })) }),
    faq: () => ({ heading: t('starterHeading'), items: three((n) => ({ q: t('starterQuestion', { n }), a: t('starterAnswer') })), tone: 'muted' }),
    quotes: () => ({ heading: t('starterHeading'), items: [{ quote: t('starterQuote'), name: t('starterQuoteName'), role: t('starterQuoteRole') }], tone: 'muted' }),
  };
  const blank = blankSection(type);
  return { ...blank, data: data[type]?.() ?? blank.data };
}

function blankSection(type: SectionType): Section {
  const data: Record<string, unknown> =
    type === 'hero' ? { heading: '' }
      : type === 'richText' ? { text: '' }
        : type === 'image' ? { token: '' }
          : type === 'cta' ? { label: '', url: '' }
            : type === 'productGrid' ? { heading: '', storeOrgId: '', productIds: [] }
              : type === 'entityList' ? { heading: '', tenantId: '', typeName: '', titleField: '' }
                : type === 'entityDetail' ? { heading: '', tenantId: '', typeName: '', entityId: '', titleField: '' }
                  : type === 'video' ? { title: '', description: '', src: '', poster: '', length: '' }
                    // ADR 1080 — a design section starts empty; the server asks for what it needs.
                    : type === 'statusTable' ? { columns: [], rows: [] }
                    : type === 'dateCalc' ? { leadWeeks: 10, floatDays: 10, approveDays: 5 }
                    : type === 'conversation' ? { exchanges: [] }
                    : type === 'featureIndex' ? { groups: [] }
                    : type === 'decisionTree' ? { trees: [] }
                    : type === 'scheduleSim' ? { milestones: [], decisions: [] }
                    : type === 'films' ? { films: [] }
                    // ADR 1105 — example figures so the worksheet shows a worked answer at once.
                    : type === 'marginCalc' ? { cost: 4000, markup: 25 }
                    : type === 'allowanceGap' ? { lines: [] }
                    : type === 'partyViews' ? { parties: [] }
                    : type === 'stageChart' ? { stages: [] }
                    // ADR 1243 — an embed needs its URL and frame title; the estimator
                    // starts with a small worked model the author replaces.
                    : type === 'embed' ? { src: '', title: '' }
                    : type === 'downtimeCalc' ? DOWNTIME_EXAMPLE
                    : { columns: [{ text: '' }] };
  return { sectionId: `new:${Math.random().toString(36).slice(2)}`, type, data };
}

/** ADR 1243 D4 — a new estimator's starting model: enough to compute an answer. */
const DOWNTIME_EXAMPLE = {
  guesses: [5000, 10000, 50000],
  industries: [{ label: 'General merchandise', ecom: 150, retail: 1000, wholesale: 2500 }],
  sizes: [{ label: 'Under 100,000 sq. ft.', points: 1 }, { label: '100,000 sq. ft. or more', points: 3 }],
  hoursOptions: [{ label: '8 hours', hours: 8, points: 1 }, { label: '16 hours', hours: 16, points: 2 }, { label: '24 hours', hours: 24, points: 4 }],
  durations: [{ label: '30 minutes', hours: 0.5 }, { label: '1 hour', hours: 1 }, { label: '4 hours', hours: 4 }],
  allowCustomDuration: true,
  ordersBands: [{ max: 2499, points: 1 }, { max: 9999, points: 2 }, { max: 1e12, points: 4 }],
  laborBands: [{ max: 49, points: 1 }, { max: 149, points: 2 }, { max: 1e12, points: 4 }],
  ecomBands: [{ max: 25, points: 1 }, { max: 50, points: 2 }, { max: 100, points: 4 }],
  supportLevels: [{ label: 'Standard', min: 0, max: 9 }, { label: 'Enhanced', min: 10, max: 14 }, { label: 'Critical', min: 15, max: 100 }],
  laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5, mixEcom: 30, mixRetail: 30, mixWholesale: 40,
};
