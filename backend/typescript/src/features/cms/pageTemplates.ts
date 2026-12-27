/**
 * Campaign Studio PAG-06 — ready page templates, sorted by goal and industry.
 *
 * A template is a list of ordinary sections with placeholder copy written as
 * `[TODO: …]`, the marker that stops a page going live (`publishBlockers`), so a
 * forgotten placeholder can never reach a reader. Using one creates a DRAFT page through the normal create route, so a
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

// A hero takes no stock artwork, and questions sit on a band: that is what spaces them.
const FORM_SLOT = { type: 'richText', data: { heading: '[TODO: Your form goes here]', text: '[TODO: Add a Form section here and choose your form. Then delete this note.]' } };
const PROOF_SLOT = { type: 'richText', data: { heading: '[TODO: Proof]', text: '[TODO: Add a real customer quote, result or logo here, with the customer\'s permission. Delete this section if you have none yet.]' } };
const faq = (items: Array<[string, string]>): PageTemplate['sections'][number] => ({ type: 'faq', data: { heading: 'Questions', items: items.map(([q, a]) => ({ q, a })), tone: 'muted' } });
const cards = (heading: string, items: Array<[string, string]>): PageTemplate['sections'][number] => ({ type: 'columns', data: { heading, columns: items.map(([title, text]) => ({ title, text })) } });
const steps = (heading: string, items: Array<[string, string]>): PageTemplate['sections'][number] => ({ type: 'columns', data: { ...cards(heading, items).data, layout: 'steps' } });

export const PAGE_TEMPLATES: readonly PageTemplate[] = [
  {
    templateId: 'lead-magnet', name: 'Guide download', goal: 'lead', industry: 'general',
    description: 'Offer a guide or checklist in return for an email address.',
    sections: [
      { type: 'hero', data: { eyebrow: '[TODO: Free guide]', heading: '[TODO: The result the reader gets from the guide]', subheading: '[TODO: One sentence on who it is for and what is inside.]', visual: 'none' } },
      cards('[TODO: What is inside]', [['[TODO: Takeaway 1]', '[TODO: One line on what the reader learns.]'], ['[TODO: Takeaway 2]', '[TODO: One line on what the reader learns.]'], ['[TODO: Takeaway 3]', '[TODO: One line on what the reader learns.]']]),
      FORM_SLOT,
      PROOF_SLOT,
      faq([['[TODO: Is it really free?]', '[TODO: Yes. Say what you will send and how often.]'], ['[TODO: Who wrote it?]', '[TODO: One line on the author and why they know this.]']]),
    ],
  },
  {
    templateId: 'demo-request', name: 'Demo request', goal: 'lead', industry: 'saas',
    description: 'Explain the product in one screen and ask for a demo.',
    sections: [
      { type: 'hero', data: { heading: '[TODO: What the product lets the customer do]', subheading: '[TODO: Who it is for and the main problem it removes.]', ctaLabel: 'Book a demo', visual: 'none' } },
      cards('[TODO: How it helps]', [['[TODO: Benefit 1]', '[TODO: The outcome, then how the product gets there.]'], ['[TODO: Benefit 2]', '[TODO: The outcome, then how the product gets there.]'], ['[TODO: Benefit 3]', '[TODO: The outcome, then how the product gets there.]']]),
      PROOF_SLOT,
      FORM_SLOT,
      faq([['[TODO: How long is the demo?]', '[TODO: Say the length and who joins.]'], ['[TODO: What does it cost?]', '[TODO: Give the price or say how pricing works.]'], ['[TODO: Does it work with our tools?]', '[TODO: List the integrations you support.]']]),
    ],
  },
  {
    templateId: 'consultation', name: 'Consultation booking', goal: 'lead', industry: 'professional-services',
    description: 'Invite a first call and say what happens on it.',
    sections: [
      { type: 'hero', data: { heading: '[TODO: The outcome your client wants]', subheading: '[TODO: Who you work with and what you do for them.]', ctaLabel: 'Book a call', visual: 'none' } },
      steps('[TODO: How the first call works]', [['[TODO: Tell us the problem]', '[TODO: What you ask before the call.]'], ['[TODO: We look at it together]', '[TODO: What you cover on the call and how long it takes.]'], ['[TODO: You get a plan]', '[TODO: What the client leaves with, whether or not they hire you.]']]),
      { type: 'richText', data: { heading: '[TODO: About us]', text: '[TODO: Two or three sentences on your experience, your qualifications and the kind of client you serve best.]' } },
      PROOF_SLOT,
      FORM_SLOT,
    ],
  },
  {
    templateId: 'local-quote', name: 'Quote request', goal: 'lead', industry: 'local-services',
    description: 'For a local service: where you work, what you do, and a quote form.',
    sections: [
      { type: 'hero', data: { heading: '[TODO: Service] in [TODO: town or area]', subheading: '[TODO: What you do, how soon you can come, and the area you cover.]', ctaLabel: 'Get a quote', visual: 'none' } },
      cards('[TODO: What we do]', [['[TODO: Service 1]', '[TODO: What is included.]'], ['[TODO: Service 2]', '[TODO: What is included.]'], ['[TODO: Service 3]', '[TODO: What is included.]']]),
      PROOF_SLOT,
      FORM_SLOT,
      faq([['[TODO: Which areas do you cover?]', '[TODO: List the towns or postcodes.]'], ['[TODO: How is the price worked out?]', '[TODO: Say what the quote is based on.]'], ['[TODO: Are you licensed and insured?]', '[TODO: State the licence and cover you hold.]']]),
    ],
  },
  {
    templateId: 'product-launch', name: 'Product launch', goal: 'sale', industry: 'ecommerce',
    description: 'Present one product, its benefits and a buy button.',
    sections: [
      { type: 'hero', data: { eyebrow: '[TODO: New]', heading: '[TODO: Product name: the main benefit]', subheading: '[TODO: What it is and who it is for.]', ctaLabel: 'Buy now', visual: 'none' } },
      cards('[TODO: Why people choose it]', [['[TODO: Benefit 1]', '[TODO: What it does for the buyer.]'], ['[TODO: Benefit 2]', '[TODO: What it does for the buyer.]'], ['[TODO: Benefit 3]', '[TODO: What it does for the buyer.]']]),
      { type: 'richText', data: { heading: '[TODO: The details]', text: '[TODO: Materials, sizes, what is in the box, and anything a buyer asks before ordering.]' } },
      PROOF_SLOT,
      faq([['[TODO: How long does delivery take?]', '[TODO: Give the delivery times and costs.]'], ['[TODO: Can I return it?]', '[TODO: State your returns policy.]']]),
      { type: 'cta', data: { heading: '[TODO: Ready to order?]', label: 'Buy now', url: '' } },
    ],
  },
  {
    templateId: 'free-trial', name: 'Free trial', goal: 'sale', industry: 'saas',
    description: 'Lead with the outcome, show how it works, and start a trial.',
    sections: [
      { type: 'hero', data: { heading: '[TODO: The job the product does for the customer]', subheading: '[TODO: Who it is for. What the trial includes and how long it lasts.]', ctaLabel: 'Start free trial', visual: 'none' } },
      steps('[TODO: How it works]', [['[TODO: First step]', '[TODO: What the customer does first.]'], ['[TODO: Second step]', '[TODO: What happens next.]'], ['[TODO: Result]', '[TODO: What the customer has at the end.]']]),
      PROOF_SLOT,
      faq([['[TODO: Do I need a card to start?]', '[TODO: Say whether the trial needs payment details.]'], ['[TODO: What happens when the trial ends?]', '[TODO: Say what the customer is charged, or that nothing is charged.]'], ['[TODO: Can I cancel?]', '[TODO: Say how.]']]),
      { type: 'cta', data: { heading: '[TODO: Try it yourself]', label: 'Start free trial', url: '' } },
    ],
  },
  {
    templateId: 'webinar-signup', name: 'Webinar sign-up', goal: 'event', industry: 'general',
    description: 'Date, topic, speakers and a sign-up form for an online event.',
    sections: [
      { type: 'hero', data: { eyebrow: '[TODO: Date and time, with time zone]', heading: '[TODO: Webinar title]', subheading: '[TODO: What attendees will be able to do afterwards.]', visual: 'none' } },
      cards('[TODO: What we will cover]', [['[TODO: Topic 1]', '[TODO: One line.]'], ['[TODO: Topic 2]', '[TODO: One line.]'], ['[TODO: Topic 3]', '[TODO: One line.]']]),
      { type: 'richText', data: { heading: '[TODO: Speakers]', text: '[TODO: Name, role and one sentence on each speaker.]' } },
      FORM_SLOT,
      faq([['[TODO: Will there be a recording?]', '[TODO: Say whether and how people get it.]'], ['[TODO: Does it cost anything?]', '[TODO: State the price, or that it is free.]']]),
    ],
  },
  {
    templateId: 'waitlist', name: 'Waitlist', goal: 'waitlist', industry: 'general',
    description: 'Announce something that is coming and collect interest.',
    sections: [
      { type: 'hero', data: { eyebrow: '[TODO: Coming soon]', heading: '[TODO: What is coming and why it matters]', subheading: '[TODO: When you expect to open, if you know. What people on the list get.]', visual: 'none' } },
      cards('[TODO: What to expect]', [['[TODO: Point 1]', '[TODO: One line.]'], ['[TODO: Point 2]', '[TODO: One line.]'], ['[TODO: Point 3]', '[TODO: One line.]']]),
      FORM_SLOT,
      faq([['[TODO: When does it open?]', '[TODO: Give a date or say that you will email the list.]'], ['[TODO: What will you email me?]', '[TODO: Say what and how often.]']]),
    ],
  },
];

export function listPageTemplates(filter: { goal?: PageTemplateGoal; industry?: PageTemplateIndustry } = {}): PageTemplate[] {
  return PAGE_TEMPLATES.filter((t) => (!filter.goal || t.goal === filter.goal) && (!filter.industry || t.industry === filter.industry));
}
