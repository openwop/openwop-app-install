/**
 * Campaign Studio PAG-06 — ready page templates, sorted by goal and industry.
 *
 * A template is a list of ordinary sections with placeholder copy in square
 * brackets. Using one creates a DRAFT page through the normal create route, so a
 * template can hold nothing a person could not have typed: every section passes
 * the same validation (`test/cms-page-templates.test.ts` creates each one).
 *
 * Templates never invent proof. There is no customer quote, number or logo in
 * any of them: a proof slot is a bracketed instruction to add a real one. A form
 * section is a reference to a form of the org, which a template cannot know, so
 * the slot for it is an instruction too.
 */
export const PAGE_TEMPLATE_GOALS = ['lead', 'sale', 'event', 'waitlist'] as const;
export type PageTemplateGoal = typeof PAGE_TEMPLATE_GOALS[number];
export const PAGE_TEMPLATE_INDUSTRIES = ['general', 'saas', 'professional-services', 'ecommerce', 'local-services'] as const;
export type PageTemplateIndustry = typeof PAGE_TEMPLATE_INDUSTRIES[number];

export interface PageTemplate {
  templateId: string;
  name: string;
  description: string;
  goal: PageTemplateGoal;
  industry: PageTemplateIndustry;
  sections: Array<{ type: string; data: Record<string, unknown> }>;
}

const FORM_SLOT = { type: 'richText', data: { heading: '[Your form goes here]', text: '[Add a Form section here and choose your form. Then delete this note.]' } };
const PROOF_SLOT = { type: 'richText', data: { heading: '[Proof]', text: '[Add a real customer quote, result or logo here, with the customer\'s permission. Delete this section if you have none yet.]' } };
const faq = (items: Array<[string, string]>): PageTemplate['sections'][number] => ({ type: 'faq', data: { heading: 'Questions', items: items.map(([q, a]) => ({ q, a })) } });
const cards = (heading: string, items: Array<[string, string]>): PageTemplate['sections'][number] => ({ type: 'columns', data: { heading, columns: items.map(([title, text]) => ({ title, text })) } });

export const PAGE_TEMPLATES: readonly PageTemplate[] = [
  {
    templateId: 'lead-magnet', name: 'Guide download', goal: 'lead', industry: 'general',
    description: 'Offer a guide or checklist in return for an email address.',
    sections: [
      { type: 'hero', data: { eyebrow: '[Free guide]', heading: '[The result the reader gets from the guide]', subheading: '[One sentence on who it is for and what is inside.]' } },
      cards('[What is inside]', [['[Takeaway 1]', '[One line on what the reader learns.]'], ['[Takeaway 2]', '[One line on what the reader learns.]'], ['[Takeaway 3]', '[One line on what the reader learns.]']]),
      FORM_SLOT,
      PROOF_SLOT,
      faq([['[Is it really free?]', '[Yes. Say what you will send and how often.]'], ['[Who wrote it?]', '[One line on the author and why they know this.]']]),
    ],
  },
  {
    templateId: 'demo-request', name: 'Demo request', goal: 'lead', industry: 'saas',
    description: 'Explain the product in one screen and ask for a demo.',
    sections: [
      { type: 'hero', data: { heading: '[What the product lets the customer do]', subheading: '[Who it is for and the main problem it removes.]', ctaLabel: 'Book a demo' } },
      cards('[How it helps]', [['[Benefit 1]', '[The outcome, then how the product gets there.]'], ['[Benefit 2]', '[The outcome, then how the product gets there.]'], ['[Benefit 3]', '[The outcome, then how the product gets there.]']]),
      PROOF_SLOT,
      FORM_SLOT,
      faq([['[How long is the demo?]', '[Say the length and who joins.]'], ['[What does it cost?]', '[Give the price or say how pricing works.]'], ['[Does it work with our tools?]', '[List the integrations you support.]']]),
    ],
  },
  {
    templateId: 'consultation', name: 'Consultation booking', goal: 'lead', industry: 'professional-services',
    description: 'Invite a first call and say what happens on it.',
    sections: [
      { type: 'hero', data: { heading: '[The outcome your client wants]', subheading: '[Who you work with and what you do for them.]', ctaLabel: 'Book a call' } },
      cards('[How the first call works]', [['1. [Tell us the problem]', '[What you ask before the call.]'], ['2. [We look at it together]', '[What you cover on the call and how long it takes.]'], ['3. [You get a plan]', '[What the client leaves with, whether or not they hire you.]']]),
      { type: 'richText', data: { heading: '[About us]', text: '[Two or three sentences on your experience, your qualifications and the kind of client you serve best.]' } },
      PROOF_SLOT,
      FORM_SLOT,
    ],
  },
  {
    templateId: 'local-quote', name: 'Quote request', goal: 'lead', industry: 'local-services',
    description: 'For a local service: where you work, what you do, and a quote form.',
    sections: [
      { type: 'hero', data: { heading: '[Service] in [town or area]', subheading: '[What you do, how soon you can come, and the area you cover.]', ctaLabel: 'Get a quote' } },
      cards('[What we do]', [['[Service 1]', '[What is included.]'], ['[Service 2]', '[What is included.]'], ['[Service 3]', '[What is included.]']]),
      PROOF_SLOT,
      FORM_SLOT,
      faq([['[Which areas do you cover?]', '[List the towns or postcodes.]'], ['[How is the price worked out?]', '[Say what the quote is based on.]'], ['[Are you licensed and insured?]', '[State the licence and cover you hold.]']]),
    ],
  },
  {
    templateId: 'product-launch', name: 'Product launch', goal: 'sale', industry: 'ecommerce',
    description: 'Present one product, its benefits and a buy button.',
    sections: [
      { type: 'hero', data: { eyebrow: '[New]', heading: '[Product name: the main benefit]', subheading: '[What it is and who it is for.]', ctaLabel: 'Buy now' } },
      cards('[Why people choose it]', [['[Benefit 1]', '[What it does for the buyer.]'], ['[Benefit 2]', '[What it does for the buyer.]'], ['[Benefit 3]', '[What it does for the buyer.]']]),
      { type: 'richText', data: { heading: '[The details]', text: '[Materials, sizes, what is in the box, and anything a buyer asks before ordering.]' } },
      PROOF_SLOT,
      faq([['[How long does delivery take?]', '[Give the delivery times and costs.]'], ['[Can I return it?]', '[State your returns policy.]']]),
      { type: 'cta', data: { heading: '[Ready to order?]', label: 'Buy now', url: '' } },
    ],
  },
  {
    templateId: 'free-trial', name: 'Free trial', goal: 'sale', industry: 'saas',
    description: 'Lead with the outcome, show how it works, and start a trial.',
    sections: [
      { type: 'hero', data: { heading: '[The job the product does for the customer]', subheading: '[Who it is for. What the trial includes and how long it lasts.]', ctaLabel: 'Start free trial' } },
      cards('[How it works]', [['1. [First step]', '[What the customer does first.]'], ['2. [Second step]', '[What happens next.]'], ['3. [Result]', '[What the customer has at the end.]']]),
      PROOF_SLOT,
      faq([['[Do I need a card to start?]', '[Say whether the trial needs payment details.]'], ['[What happens when the trial ends?]', '[Say what the customer is charged, or that nothing is charged.]'], ['[Can I cancel?]', '[Say how.]']]),
      { type: 'cta', data: { heading: '[Try it yourself]', label: 'Start free trial', url: '' } },
    ],
  },
  {
    templateId: 'webinar-signup', name: 'Webinar sign-up', goal: 'event', industry: 'general',
    description: 'Date, topic, speakers and a sign-up form for an online event.',
    sections: [
      { type: 'hero', data: { eyebrow: '[Date and time, with time zone]', heading: '[Webinar title]', subheading: '[What attendees will be able to do afterwards.]' } },
      cards('[What we will cover]', [['[Topic 1]', '[One line.]'], ['[Topic 2]', '[One line.]'], ['[Topic 3]', '[One line.]']]),
      { type: 'richText', data: { heading: '[Speakers]', text: '[Name, role and one sentence on each speaker.]' } },
      FORM_SLOT,
      faq([['[Will there be a recording?]', '[Say whether and how people get it.]'], ['[Does it cost anything?]', '[State the price, or that it is free.]']]),
    ],
  },
  {
    templateId: 'waitlist', name: 'Waitlist', goal: 'waitlist', industry: 'general',
    description: 'Announce something that is coming and collect interest.',
    sections: [
      { type: 'hero', data: { eyebrow: '[Coming soon]', heading: '[What is coming and why it matters]', subheading: '[When you expect to open, if you know. What people on the list get.]' } },
      cards('[What to expect]', [['[Point 1]', '[One line.]'], ['[Point 2]', '[One line.]'], ['[Point 3]', '[One line.]']]),
      FORM_SLOT,
      faq([['[When does it open?]', '[Give a date or say that you will email the list.]'], ['[What will you email me?]', '[Say what and how often.]']]),
    ],
  },
];

export function listPageTemplates(filter: { goal?: PageTemplateGoal; industry?: PageTemplateIndustry } = {}): PageTemplate[] {
  return PAGE_TEMPLATES.filter((t) => (!filter.goal || t.goal === filter.goal) && (!filter.industry || t.industry === filter.industry));
}
