/**
 * ADR 1377 item 20 — a page as a visitor reads it: the document visitors get, for the page
 * as it is now (a draft too), cut into its sections, with its links and forms numbered.
 * It only reads. A form is listed with its field names; nothing here can send one.
 */
import { readCountableFormFields } from '../../host/formFieldReader.js';
import { sectionAnchorId } from '../../host/sectionAnchor.js';
import type { PageToRead, ReadingAction, ReadingScreen, VisitorReader, VisitorReading } from '../../host/visitorReadingPort.js';
import { prerenderEditedPage } from './prerenderService.js';

const MAX_CHARS = 24_000;
/** Put where words were left out, so a reader knows that something is missing there. */
const LEFT_OUT = '[…]';
/** Only there to make addresses absolute and to recognise the site's own. */
const SITE = 'https://site.invalid';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const decode = (s: string): string => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_m, e: string) => ENTITIES[e] ?? '');
const bare = (html: string): string => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag: string, name: string): string => decode(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '');

/** The words of a piece of our own HTML, one line a block, with each link put as
 *  `[label](a3)` and each picture as its description. */
export function readableText(html: string, link: (href: string, label: string) => string): string {
  return html
    .replace(/<(script|style|svg|template)\b[\s\S]*?<\/\1>/g, ' ')
    .replace(/<img\b[^>]*>/g, (tag) => (attr(tag, 'alt') ? ` (picture: ${attr(tag, 'alt').replace(/[<>]/g, ' ')}) ` : ' '))
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/g, (_m, attrs: string, inner: string) => {
      const label = bare(inner) || attr(` ${attrs}`, 'aria-label');
      const id = link(attr(attrs, 'href'), label);
      return ` [${label.replace(/[<>&]/g, ' ')}](${id}) `;
    })
    .replace(/<h[1-3]\b[^>]*>/g, '\n# ')
    .replace(/<li\b[^>]*>/g, '\n- ')
    .replace(/<\/?(?:p|div|section|header|footer|nav|ul|ol|h[1-6]|table|tr|figure|figcaption|blockquote|details|summary|br|main|dl|dt|dd)\b[^>]*>/g, '\n')
    .replace(/<[^>]*>/g, ' ')
    .split('\n').map((l) => decode(l).replace(/\s+/g, ' ').trim()).filter((l) => l && l !== '#' && l !== '-').join('\n');
}

async function formOf(tenantId: string, orgId: string, s: PageToRead['sections'][number]): Promise<{ label: string; fields: string } | null> {
  const isHeroForm = s.type === 'hero' && s.data.visual === 'form';
  if (s.type !== 'form' && !isHeroForm) return null;
  const formId = typeof s.data.formId === 'string' ? s.data.formId : '';
  const owner = typeof s.data.orgId === 'string' && s.data.orgId ? s.data.orgId : orgId;
  // Another organisation's form is drawn by its own rules; its fields are not read here.
  const fields = formId && owner === orgId ? await readCountableFormFields(tenantId, orgId, formId) : null;
  const label = typeof s.data.submitLabel === 'string' && s.data.submitLabel ? s.data.submitLabel : 'Send the form';
  return { label, fields: fields?.length ? `It asks for: ${fields.map((f) => f.label).join(', ')}.` : 'Its fields could not be read.' };
}

/** A page's parts within `max` characters. What a visitor acts on comes first: forms, then links
 *  and buttons, then headings. The words between them share the rest, and the longest texts are
 *  shortened first, so a short part stays whole wherever it stands. */
export function withinLimit(texts: readonly string[], max: number): { texts: string[]; cut: boolean } {
  if (texts.reduce((n, t) => n + t.length, 0) <= max) return { texts: [...texts], cut: false };
  // A line that is a heading or a form is one piece; any other is cut around its links.
  const pieces = texts.map((text) => text.split(/(?<=\n)/).flatMap((line) => {
    const rank = line.startsWith('(a form)') ? 0 : line.startsWith('# ') ? 2 : 3;
    return rank < 3 ? [{ s: line, rank }] : line.split(/(\[[^\]]*\]\(a\d+\))/).filter(Boolean).map((s) => ({ s, rank: /^\[[^\]]*\]\(a\d+\)$/.test(s) ? 1 : 3 }));
  }));
  // Every part may need a mark for what is missing, and a space where words were.
  let left = Math.max(0, max - pieces.length * (LEFT_OUT.length + 2) - pieces.flat().filter((p) => p.rank === 3).length);
  const kept = new Set<object>();
  for (const rank of [0, 1, 2]) for (const p of pieces.flat()) if (p.rank === rank && p.s.length <= left) { kept.add(p); left -= p.s.length; }
  // The most words a part may keep, so that together they fit.
  const words = pieces.map((part) => part.reduce((n, p) => n + (p.rank === 3 ? p.s.length : 0), 0)).sort((a, b) => a - b);
  let each = 0;
  for (const [i, n] of words.entries()) { each = Math.floor(left / (words.length - i)); if (n > each) break; left -= n; each = n; }
  return {
    cut: true,
    texts: pieces.map((part) => {
      let room = each;
      let out = '';
      let marked = false;
      for (const p of part) {
        if (kept.has(p)) { out += p.s; continue; }
        const fits = p.rank === 3 ? p.s.slice(0, room) : '';
        if (p.rank === 3) room -= fits.length;
        // End at a word, where the text has spaces.
        out += fits.length === p.s.length ? fits : fits.replace(/(\s)\S*$/, '$1');
        if (fits.length === p.s.length) continue;
        if (!marked && p.s.trim()) { out = `${out.trimEnd()} ${LEFT_OUT}`; marked = true; }
        out += p.s.endsWith('\n') ? '\n' : ' ';
      }
      return out.trim();
    }),
  };
}

/** The sections as one kind of screen shows them (`cms/sectionDevices.ts` `deviceCss`): without
 *  those hidden there, and those given a place there first, in that order. */
export function onScreen<T extends { html: string }>(sections: readonly T[], screen: ReadingScreen): T[] {
  const tag = (s: T): string => /^<[^>]*>/.exec(s.html)?.[0] ?? '';
  const place = (s: T): number => Number(attr(tag(s), screen === 'mobile' ? 'data-owp-order-m' : 'data-owp-order-d')) || Infinity;
  return sections.filter((s) => !attr(tag(s), 'data-owp-hide').split(' ').includes(screen))
    .map((s, i) => ({ s, i, at: place(s) })).sort((a, b) => (a.at === b.at ? a.i - b.i : a.at - b.at)).map(({ s }) => s);
}

export const visitorReading: VisitorReader = async (page) => {
  const { tenantId, orgId, pageId } = page;
  const drawn = await prerenderEditedPage(tenantId, orgId, pageId, { sections: page.sections }, SITE, SITE);
  if (!drawn) return null;
  const body = /<body\b[^>]*>([\s\S]*)<\/body>/.exec(drawn.html)?.[1] ?? '';
  const from = body.indexOf('<main');
  const to = body.lastIndexOf('</main>');
  if (from < 0 || to < from) return null;

  const actions: ReadingAction[] = [];
  const link = (href: string, label: string): string => {
    const path = href.startsWith(SITE) ? href.slice(SITE.length) || '/' : href;
    const end = page.linkEnd(path);
    const known = actions.find((a) => a.kind === 'link' && a.label === label && a.pageId === end.pageId && a.leavesTo === end.leavesTo && a.notReadable === end.notReadable && a.missing === end.missing);
    if (known) return known.id;
    const id = `a${actions.length + 1}`;
    actions.push({ id, kind: 'link', label, ...end });
    return id;
  };

  const main = body.slice(from, to);
  const starts = [...main.matchAll(/<(?:section|header|figure)\b[^>]*\sdata-owx-section="([^"]*)"/g)].map((m) => ({ at: m.index, id: m[1]! }));
  const sections = onScreen(starts.map((s, i) => ({ id: s.id, html: main.slice(s.at, starts[i + 1]?.at) })), page.screen);
  const pieces = [body.slice(0, from) + main.slice(0, starts[0]?.at), ...sections.map((s) => s.html), body.slice(to)];
  const forms = new Map<string, NonNullable<Awaited<ReturnType<typeof formOf>>>>();
  for (const s of page.drawnSections) {
    const form = await formOf(tenantId, orgId, s);
    const at = sectionAnchorId(s.sectionId);
    if (form && at) forms.set(at, form);
  }
  const order = page.drawnSections.map((s) => sectionAnchorId(s.sectionId));
  const parts: VisitorReading['parts'] = [];
  const whole = pieces.map((html, i) => {
    const text = readableText(html, link);
    const form = forms.get(sections[i - 1]?.id ?? '');
    if (!form) return text;
    const id = `a${actions.length + 1}`;
    actions.push({ id, kind: 'form', label: form.label });
    return `${text}\n(a form) ${form.fields} [${form.label}](${id})`.trim();
  });
  const { texts, cut } = withinLimit(whole, MAX_CHARS);
  for (const [i, text] of texts.entries()) {
    if (!text) continue;
    const sectionId = i > 0 && i < pieces.length - 1 ? sections[i - 1]!.id : undefined;
    const heading = (/^# (.+)$/m.exec(whole[i]!)?.[1] ?? '').replace(/\[([^\]]*)\]\(a\d+\)/g, '$1').trim().slice(0, 200);
    parts.push({ part: parts.length + 1, text, ...(sectionId ? { section: { sectionId, n: order.indexOf(sectionId) + 1, heading } } : {}) });
  }
  // An action whose words were left out is not one the visitor can take.
  const shown = cut ? actions.filter((a) => texts.some((t) => t.includes(`](${a.id})`))) : actions;
  return parts.length ? { pageId, title: page.title, version: page.version, live: page.live, mark: page.mark, parts, actions: shown, cut } : null;
};
