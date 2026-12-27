/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `cms_page` share resolver (with its markdown prerender), registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `cms_page`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, shareResourceNotFound, ORG_SCOPED_ENTITLEMENT, SHARE_DESCR_MAX, type ShareCard } from '../sharing/shareResolverRegistry.js';
import { designSectionMarkdown, heroQueueMarkdown } from './designSections.js';
import { componentMarkdown } from './componentText.js';
import { pricingPlans } from './pricingPlans.js';
import { getPage, resolveSharedRefs, type Section } from './cmsService.js';

/**
 * R2 SR-1 — prerender a cms page's sections to markdown for the shared viewer
 * (the commerce_order precedent: the server renders, the generic viewer shows).
 * Text-bearing sections render their content; LIVE sections (product grids,
 * forms, entity queries, the pricing tier grid) resolve at delivery time on the
 * published site and cannot ride a static share — each leaves an HONEST note
 * instead of vanishing (the "report the list" rule: silence would misrepresent
 * the page as complete). Images are references to tenant media with no public
 * URL on this surface; the caption/alt renders when authored.
 */
function cmsSectionsToMarkdown(sections: Section[]): string {
  const esc = (s: string): string => s.replace(/\|/g, '\\|');
  const parts: string[] = [];
  for (const s of sections) {
    const d = s.data as Record<string, unknown>;
    const str = (k: string): string => (typeof d[k] === 'string' ? (d[k] as string) : '');
    const head = (): string[] => [
      ...(str('eyebrow') ? [`*${str('eyebrow')}*`, ''] : []),
      ...(str('heading') ? [`## ${str('heading')}`, ''] : []),
      ...(str('lede') ? [str('lede'), ''] : []),
    ];
    switch (s.type) {
      case 'hero':
        parts.push([
          ...(str('eyebrow') ? [`*${str('eyebrow')}*`, ''] : []),
          ...(str('heading') ? [`# ${str('heading')}`, ''] : []),
          ...(str('subheading') ? [str('subheading')] : []),
          ...(str('body') ? ['', str('body')] : []), // ADR 1066 D2
        ].join('\n'));
        break;
      case 'richText':
        parts.push([...head(), str('text')].join('\n'));
        break;
      case 'cta':
        parts.push([
          ...head(),
          ...(str('subheading') ? [str('subheading'), ''] : []),
          str('url') ? `[${str('label')}](${str('url')})` : `**${str('label')}**`,
          // #6150 — the queue card's rows, and the photo's words (media has no public URL here).
          ...(heroQueueMarkdown(d.queue) ? ['', heroQueueMarkdown(d.queue)] : []),
          ...(str('imageToken') && str('alt') ? ['', `*${str('alt')}*`] : []),
        ].join('\n'));
        break;
      case 'columns': {
        const cols = Array.isArray(d.columns) ? d.columns as { title?: string; text?: string }[] : [];
        parts.push([
          ...head(),
          ...cols.map((c) => (c.title ? `- **${c.title}** — ${c.text ?? ''}` : `- ${c.text ?? ''}`)),
        ].join('\n'));
        break;
      }
      case 'faq': {
        const items = Array.isArray(d.items) ? d.items as { q?: string; a?: string }[] : [];
        parts.push([
          ...head(),
          ...items.flatMap((it) => [`### ${it.q ?? ''}`, '', it.a ?? '', '']),
        ].join('\n'));
        break;
      }
      case 'quotes': {
        const items = Array.isArray(d.items) ? d.items as { quote?: string; name?: string; role?: string }[] : [];
        parts.push([
          ...head(),
          ...items.flatMap((it) => {
            const by = [it.name, it.role].filter(Boolean).join(', ');
            return [`> ${it.quote ?? ''}`, ...(by ? [`> — *${by}*`] : []), ''];
          }),
        ].join('\n'));
        break;
      }
      case 'video': {
        // ADR 0843 — the film's title, description and a link to it.
        const src = /^https:\/\//i.test(str('src')) ? str('src') : '';
        parts.push([
          ...head(),
          ...(str('title') ? [`**${str('title')}**${str('length') ? ` (${str('length')})` : ''}`, ''] : []),
          ...(str('description') ? [str('description'), ''] : []),
          ...(src ? [`[Watch the video](${src})`, ''] : []),
        ].join('\n'));
        break;
      }
      case 'fields': {
        // ADR 0748 — flat named scalars (a protocol-authored section).
        const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
        parts.push(Object.entries(d).map(([k, v]) => [k, text(v)] as const).filter(([, v]) => v).map(([k, v]) => `- **${k}**: ${v}`).join('\n'));
        break;
      }
      case 'comparison': {
        const columns = Array.isArray(d.columns) ? (d.columns as string[]) : [];
        const rows = Array.isArray(d.rows) ? d.rows as { label?: string; cells?: string[] }[] : [];
        parts.push([
          ...head(),
          `| | ${columns.map(esc).join(' | ')} |`,
          `|---|${columns.map(() => '---').join('|')}|`,
          ...rows.map((r) => `| ${esc(r.label ?? '')} | ${(r.cells ?? []).map(esc).join(' | ')} |`),
          ...(str('legend') ? ['', `*${str('legend')}*`] : []),
          ...(str('note') ? ['', `*${str('note')}*`] : []),
        ].join('\n'));
        break;
      }
      case 'image':
        // Media tokens have no public URL on this surface — render the words.
        if (str('caption') || str('alt')) parts.push(`*${str('caption') || str('alt')}*`);
        break;
      case 'statusTable': case 'dateCalc': case 'conversation': case 'featureIndex': case 'decisionTree': case 'scheduleSim': case 'films': case 'marginCalc': case 'allowanceGap': case 'partyViews': case 'stageChart': case 'downtimeCalc': case 'embed': {
        // ADR 1080 (+ ADR 1082 `films`) — the design section types, through the same markdown projection.
        const md = designSectionMarkdown(s.type, d, head().join('\n'));
        if (md) parts.push(md);
        break;
      }
      case 'component': { // ADR 1365 — its words. Pictures have no address here.
        const md = [...head(), componentMarkdown(d)].filter(Boolean).join('\n').trim();
        if (md) parts.push(md);
        break;
      }
      case 'pricing':
      case 'productGrid':
      case 'form':
      case 'entityList':
      case 'entityDetail': {
        // ADR 1069 D4 — a pricing section's authored plans are its own words, so
        // a static share carries them. Without plans it is the live billing read.
        const plans = s.type === 'pricing' ? pricingPlans(d) : [];
        if (plans.length > 0) {
          parts.push([
            ...head(),
            ...plans.flatMap((p) => [`**${p.name}**${p.status ? ` · ${p.status}` : ''}`, ...(p.blurb ? [p.blurb] : []), '']),
          ].join('\n').trim());
          break;
        }
        // Live-resolved at delivery time; a static share cannot carry them.
        parts.push([
          ...head(),
          '*This section shows live content on the published page and isn’t included in this shared view.*',
        ].join('\n'));
        break;
      }
      default:
        break;
    }
  }
  return parts.filter((p) => p.trim().length > 0).join('\n\n');
}

/** A short description from the first hero/richText section text, bounded. */
function describeSections(sections: Section[], fallback: string): string {
  for (const s of sections) {
    const d = s.data as Record<string, unknown>;
    const text = typeof d.subheading === 'string' ? d.subheading
      : typeof d.text === 'string' ? d.text
        : typeof d.heading === 'string' ? d.heading : '';
    if (text.trim().length > 0) return text.trim().slice(0, SHARE_DESCR_MAX);
  }
  return fallback;
}

/** The first hero/image section's media token, for the social card. */
function heroImageToken(sections: Section[]): string | undefined {
  for (const s of sections) {
    const d = s.data as Record<string, unknown>;
    const token = typeof d.imageToken === 'string' ? d.imageToken : typeof d.token === 'string' ? d.token : '';
    if (token) return token;
  }
  return undefined;
}

/** Register `cms_page` (idempotent: a later registration replaces). */
export function registerCmsShareResolvers(): void {
  registerShareResolver('cms_page', {
    // SHARE-1 — `null` BY MEASUREMENT, not by omission: `cms` declares no
    // `toggleDefault` (ALWAYS-ON since ADR 0027), so there is no owning toggle
    // to consult and `resolveOne('cms', …)` returns null for every tenant. A
    // fail-closed gate here would dark-fail every CMS preview link that has
    // ever been minted. The honest consequence — no kill-switch exists for this
    // type — is now stated in `feature.ts`, `FEATURES.md` and ADR 0013 rather
    // than papered over by a claim that a gate is applied.
    toggleId: null,
    async validate(tenantId, orgId, resourceId) {
      if (!(await getPage(tenantId, orgId, resourceId))) throw shareResourceNotFound(resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      const raw = await getPage(tenantId, orgId, resourceId);
      if (!raw) return null;
      // ADR 0204 C4 — a shared/preview view renders CONTENT, so shared-section
      // refs resolve here just as they do on the published delivery path.
      const p = await resolveSharedRefs(raw);
      // R2 SR-1 — the shared viewer renders MARKDOWN (the commerce_order
      // precedent); without this prerender the picker's DEFAULT type rendered
      // "Nothing to show here". Sections stay on the wire for future rich
      // rendering; `markdown` is what the generic viewer shows today.
      return { kind: 'cms_page', title: p.title, slug: p.slug, status: p.status, sections: p.sections, updatedAt: p.updatedAt, markdown: cmsSectionsToMarkdown(p.sections) };
    },
    async card(tenantId, orgId, resourceId) {
      const p = await getPage(tenantId, orgId, resourceId);
      if (!p) return null;
      const c: ShareCard = { title: p.title, description: describeSections(p.sections, p.title) };
      const hero = heroImageToken(p.sections);
      if (hero) c.imageToken = hero;
      return c;
    },
    entitlement: ORG_SCOPED_ENTITLEMENT,
  });
}
