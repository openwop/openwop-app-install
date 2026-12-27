# ADR 1351 — dynamic text from campaign link parameters

Status: implemented

Campaign Studio requirement **PAG-10** ("dynamic text from ad or campaign
parameters, with safe defaults"). Builds on ADR 0384 (prerender), ADR 1015 (the
custom-domain visitor runtime) and ADR 0009 (public content safety).

## Context

A landing page could not echo the ad that brought a visitor ("Trail shoes for every
run" for the ad keyword *trail shoes*). Tools such as Unbounce and Instapage do this
with a token in page text that the visit's link fills, and a default for every other
visit.

The value comes from a link anyone can make. So it is visitor-supplied text appearing
in a client's headline: a content-spoofing route, and an injection route if handled
as markup.

## Decision

- **D1: the token.** `{{param|Default text}}` in any section text or the page
  title. `param` is one of `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`,
  `utm_content`. The default is required (1–80 characters, no `{`, `}` or `|`). Text
  shaped like a token that breaks either rule is not a token: it shows as written,
  and the editor warns about it.
- **D2: which values show (user decision 2026-12-22).** Any value from those five
  parameters may show, if it is plain words: letters, numbers, spaces and
  `- ' . , &`, at most 40 characters, with no web or email address (`://`, `www.`,
  `@`, or a dot followed by letters, so `example.com` is refused but `St. Louis`
  passes). Anything else shows the default. Whitespace is collapsed. There is no
  per-token allowlist: the user chose this over listing values by hand.
- **D3: always text.** Every path inserts the value as text: React text in the SPA,
  `textContent` in the runtime. Markup in a value is either refused by D2 or shown
  literally. It never becomes HTML.
- **D4: one cacheable document.** The server never reads the visitor's link to
  render a page. Every prerendered page (`sendPrerenderHtml`, and the platform
  origin's crawler door) renders the default:
  - in text, as `<span data-owp-dt="param">default</span>`;
  - inside a tag (an attribute) and inside `<title>`, `<script>`, `<style>`,
    `<textarea>` and `<noscript>`, as the bare default.

  The transform runs on the final HTML, so the default keeps the encoding its
  context gave it. The prerender cache key, its TTL and `Vary` are unchanged, and a
  value in the link is never reflected by the server.
- **D5: who fills.**
  - On a custom domain, the site runtime fills the spans from `location.search`
    at start. It runs before, and regardless of, the consent decision, because it
    stores nothing and sends nothing.
  - In the app, `RenderSections` in public mode fills every section string. That
    covers the front page, blog posts and the funnel viewer.
  - The editor canvas shows tokens as written. The editor's public preview takes
    the values typed into its "Preview with link values" inputs, passed through D2,
    and says when a value would not be shown.
- **D6: one grammar.** The token pattern lives in
  `frontend/react/src/features/cms/dynamicText.ts`, which has no dependencies so the
  runtime can import it, and in `backend/.../publishing/dynamicText.ts`. The
  prerender test asserts the two are the same string.

## Security review (2026-12-23)

An independent review found nothing a visitor can turn into markup, script, an
attribute or an executable address: the value has no `<`, `:`, `/`, `(` or `#`, and
it reaches the page only as text. Bidi overrides, zero-width characters and
combining marks are refused, because they are not letters, numbers or the listed
punctuation. The prerender cache never sees the query string. Four findings were fixed:

- **F1 (medium): only display text is filled.** At first every string in a section
  was filled. An author's token in a video address, an image token, an id or a
  setting such as `target` would have let a link choose the video, the asset or the
  id. The SPA now fills only an allow list of display-text fields (`TEXT_KEYS` in
  `dynamicText.ts`: heading, text, caption, label, …). Every other field keeps its
  token as written, and the editor lists it among the tokens that will not be
  filled. A field added later is safe until someone lists it.
- **F2 (low): a default never changes where a link goes.** Links are checked with
  the token still in them. So on the server, `/{{utm_term|/evil.com}}` passed as
  internal and was then served as `//evil.com`. The server now leaves tokens as
  written in every address attribute (`href`, `src`, `srcset`, `action`,
  `formaction`, `poster`, `data`, `cite`, `background`, `ping`, `manifest`,
  `xlink:href`) and in a `<meta http-equiv="refresh">`.
- **F3 (low): dotted numbers and digit domains.** The address check now refuses a
  dot followed by two or more letters or digits (`paypal.c0m`) and any dotted
  number (`10.0.0.1`). A decimal such as "2.50" is refused too and shows the
  default. "St. Louis" still passes.
- **F4 (low): documentation.** Tokens inside `<code>`, `<pre>`, `<kbd>` and
  `<samp>` stay as written, so a help page that documents a token shows it.
- The runtime fills only `span[data-owp-dt]`, the element the server renders.

## Alternatives weighed

- **Author-listed values per token.** Nobody could put their own words on a page.
  But every keyword has to be listed by hand, and an unlisted keyword silently
  shows the default. The user chose D2.
- **Server-side fill.** The visitor would see the value without JavaScript. But it
  would split the prerender cache per link and reflect a query value into server
  HTML. Rejected for D4.

## Limits

- **Content spoofing is reduced, not removed.** Anyone can still make a link that
  puts up to 40 plain-word characters into a client's headline. It shows only to
  whoever opens that link.
- **Custom domains need the runtime.** On a custom domain, a value appears only
  where the visitor runtime is on (`custom-domains.visitor-runtime`). Elsewhere the
  page shows its defaults.
- **Five parameters only.** Tokens cover the five UTM parameters. Ad-platform
  parameters (`gclid`, `{keyword}` ValueTrack) are not read.
- **Prerender visitors** (crawlers, no-JavaScript visitors) see defaults.
- **The two halves differ on non-text fields.** The server cannot tell which field
  a text node came from, so on a custom domain a token in any field rendered as text
  (a price label, a unit) is filled, while the SPA leaves it as written. Address
  attributes are left as written on both.
- **No checks on generated text.** AI section tools and translation do not
  generate or check tokens. A translated page keeps the tokens its translator
  keeps.

## Verification

| What | Where | Witness (break → red) |
|---|---|---|
| D4 spans in text, defaults in attributes and title, no reflection, platform bot door, D6 one grammar | `backend/typescript/test/adr0384-prerender-routes.test.ts` "dynamic text" | no render at send, no render on bot door, attributes get spans, title gets span, grammar drift |
| D2/D3 value rule, public fill, editor shows tokens, preview values | `frontend/react/src/features/cms/__tests__/SectionRenderer.safeHref.test.tsx` | no length cap, no address check, markup allowed, bare domain passes, public not filled, editor filled |
| D5 runtime fills spans as text before consent | `frontend/react/src/site-runtime/__tests__/siteRuntime.test.tsx` | runtime innerHTML, runtime no fill |
| D1/D5 editor warning and preview inputs | `frontend/react/src/features/cms/__tests__/CmsPage.test.tsx` "dynamic text" | preview ignores values, preview unsafe shown, no invalid warning, no-default token valid |

| F1 display text only, editor flags others | `SectionRenderer.safeHref.test.tsx` "fills display text only" | every field filled, scan ignores field |
| F2/F4 address attributes, refresh and code as written | `adr0384-prerender-routes.test.ts` "dynamic text" | href gets default, refresh filled, code filled |
| F3 dotted numbers, digit domains; runtime spans only | `SectionRenderer.safeHref.test.tsx`, `siteRuntime.test.tsx` | dotted numbers pass, any element filled |

24 breaks, all red; each restored and re-checked.
