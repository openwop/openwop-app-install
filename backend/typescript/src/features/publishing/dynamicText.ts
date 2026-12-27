/**
 * ADR 1351 (Campaign Studio PAG-10) — dynamic text, the server's half.
 *
 * A page's text may hold `{{utm_term|Running shoes}}`. The prerendered HTML must
 * never show the raw token, and it must stay one cacheable document for every
 * visitor, so the server renders the DEFAULT:
 *   - in text, inside `<span data-owp-dt="utm_term">Running shoes</span>`, which
 *     the site runtime (`frontend/react/src/site-runtime/main.ts`) fills from the
 *     visitor's own link, as text, when the value is plain words;
 *   - inside a tag's attribute, and inside <title>, <script>, <style>,
 *     <textarea> and <noscript>, as the bare default;
 *   - NOT AT ALL inside an address attribute (href, src, action, …) or inside
 *     <code>, <pre>, <kbd> and <samp>: the token stays as written. A default must
 *     never change where a link goes after the link was checked with the token in
 *     it (`/{{utm_term|/evil.com}}` would otherwise become `//evil.com`), and a
 *     page that documents a token shows it.
 *
 * It runs on the final HTML, after escaping, so the default is substituted in
 * whatever encoding its context already gave it, never escaped twice and never
 * unescaped. The grammar is the frontend's (`frontend/react/src/features/cms/
 * dynamicText.ts`); `test/adr0384-prerender-routes.test.ts` pins the two together.
 */
export const DYNAMIC_TOKEN_SOURCE = String.raw`\{\{(utm_source|utm_medium|utm_campaign|utm_term|utm_content)\|([^{}|]{1,80})\}\}`;

const RAW_TEXT = new Set(['title', 'script', 'style', 'textarea', 'noscript']);
const AS_WRITTEN = new Set(['code', 'pre', 'kbd', 'samp']);
const ADDRESS_ATTR = new Set(['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'data', 'cite', 'background', 'xlink:href', 'ping', 'manifest']);

/** A tag with each non-address attribute's tokens replaced by their defaults. */
function tagWithDefaults(tag: string, token: RegExp): string {
  if (!tag.includes('{{')) return tag;
  // A refresh's `content` is an address (`0;url=…`): leave that tag as written.
  if (/^<meta\b/i.test(tag) && /http-equiv\s*=\s*["']?refresh/i.test(tag)) return tag;
  return tag.replace(/(\s)([^\s=/>"']+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/g, (m, sp: string, name: string, eq: string, value: string) => {
    if (ADDRESS_ATTR.has(name.toLowerCase())) return m;
    return `${sp}${name}${eq}${value.replace(token, (_t, _n: string, d: string) => d)}`;
  });
}

export function renderDynamicText(html: string): string {
  if (!html.includes('{{')) return html;
  const token = new RegExp(DYNAMIC_TOKEN_SOURCE, 'g');
  let out = '';
  let raw: string | null = null; // inside a raw-text element: defaults only
  let literal: string | null = null; // inside code/pre/kbd/samp: as written
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    const text = lt === -1 ? html.slice(i) : html.slice(i, lt);
    out += literal ? text
      : raw ? text.replace(token, (_m, _n: string, d: string) => d)
      : text.replace(token, (_m, n: string, d: string) => `<span data-owp-dt="${n}">${d}</span>`);
    if (lt === -1) break;
    const gt = html.indexOf('>', lt);
    if (gt === -1) { out += html.slice(lt); break; }
    const tag = html.slice(lt, gt + 1);
    out += tagWithDefaults(tag, token);
    const name = /^<(\/?)([a-zA-Z][\w-]*)/.exec(tag);
    if (name) {
      const el = name[2]!.toLowerCase();
      const opening = !name[1] && !tag.endsWith('/>');
      if (opening && !raw && !literal && RAW_TEXT.has(el)) raw = el;
      else if (name[1] && raw === el) raw = null;
      if (opening && !raw && !literal && AS_WRITTEN.has(el)) literal = el;
      else if (name[1] && literal === el) literal = null;
    }
    i = gt + 1;
  }
  return out;
}
