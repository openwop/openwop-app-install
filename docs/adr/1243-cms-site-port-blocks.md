# ADR 1243 — CMS blocks for porting an existing marketing site

Status: Accepted (implemented in the PR that carries this ADR)

## Context

A white-label install is porting a whole existing marketing site (TGW Logistics North
America, tgwna.com, built on Wix Studio) onto the CMS, with the rule that missing blocks
are built here, upstream, never in the adopter's overlay. Walking that site against the
section vocabulary left six gaps:

1. Its films are YouTube videos. A `video` section required a self-hosted file and a
   poster (ADR 0843), and showed YouTube only as a link.
2. Its video pages are tile grids that open the film in a modal player.
3. Two pages frame interactive apps hosted elsewhere (a downtime calculator and the "WERX
   Warehouse Story"). There was no section that frames a page.
4. The downtime calculator is a four-step estimator (a guess, the operation, the order
   mix, the result) with a fixed formula. Porting it natively removes the dependency on a
   third-party host.
5. Its call-to-action bands play a muted background film, as the `video` hero does
   (ADR 1150 D3), but `cta` only took a photo.
6. Its header has no Pricing link. `PublicShell` added `/pricing` to every install's nav
   unconditionally, and the primary filter always kept it.

Two defects surfaced during the port and were fixed here too (D8).

Nothing here touches the wire: these are host CMS section types and a brand build
variable. No RFC is needed.

## Decision

**D1 — YouTube-only `video`.** `src` and `poster` are no longer required when a
`youtubeUrl` is set. The URL must name a video: watch, youtu.be, embed, shorts or live
(`youtubeVideoId`, mirrored on both halves). A channel or playlist URL is a 400. `length`
is optional for a YouTube-only film. The page renders a facade: the poster (or a plain
frame) and a Play button. Nothing loads from YouTube until Play is pressed. Then the
`www.youtube-nocookie.com` player replaces the facade and takes focus. The VideoObject
uses `embedUrl` instead of `contentUrl` when there is no file. It still requires a
thumbnail, so a posterless YouTube film emits none rather than an invalid one.

**D2 — `films` YouTube films and a dialog player.** Each film may be a YouTube video under
the D1 rules. `player: 'dialog'` (base only) renders the films as tiles: poster, title and
length. A tile opens a native modal `<dialog>` that is already playing. Escape, the close
button or a click on the backdrop closes it. Closing unmounts the player, which stops
playback, and returns focus to the tile.

**D3 — `embed` (new design section type).** `{ src, title, size?: 'short'|'medium'|'tall',
note? }`.
- `src` must be https and carry no credentials. Its origin must be in
  `OPENWOP_CMS_EMBED_ORIGINS`, a comma- or space-separated list of https origins, read on
  every save. Unset frames nothing.
- `title` names the frame and is required.
- The frame is lazy, with
  `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"`
  (no top navigation) and `referrerpolicy=strict-origin-when-cross-origin`.
- The page's `frame-src` is the second check, and each install lists its origins there.
- A stored row (ADR 1112 D8) keeps an https URL whose origin has since left the list, so
  an old page still publishes or erases.
- The prerender links the framed page.

**D4 — `downtimeCalc` (new design section type).** The arithmetic lives in
`downtimeMath.ts`, mirrored on both halves (the ADR 1105 D7 rule):
- `delayed = orders ÷ hours × downtime`;
- `aov` is the custom value, or the mix-weighted industry value;
- `revenue = delayed × aov`;
- `labor = force × rate × downtime × loss`;
- `disruption = downtime × multiplier`;
- support points are the sum of size, orders band, labor band, hours and e-commerce band
  points. The support level is the first level whose min–max range covers them.

The model is the section's data, so it carries no site constants:
- `industries[{label, ecom, retail, wholesale}]`, `sizes[{label, points}]`,
  `hoursOptions[{label, hours, points}]`, `durations[{label, hours}]`,
  `allowCustomDuration`;
- `ordersBands`, `laborBands` and `ecomBands`, each `[{max, points}]`;
- `supportLevels[{label, min, max}]`;
- `laborRate`, `productivityLoss` (0–1) and `recoveryMultiplier`;
- `guesses[]`, the starting mix `mixEcom` / `mixRetail` / `mixWholesale` (it must total
  100), `currency`, and `ctaLabel` / `ctaUrl`.

Every visible string is an optional authored key (`DOWNTIME_LABEL_KEYS`,
`DOWNTIME_TEXT_KEYS`), with locale defaults for the generic ones. The comparison and
level lines take `{guess}`, `{revenue}` and `{level}`.

Overlays and privacy:
- An overlay translates words only. Top-level figures are dropped, and list figures are
  restored from the base (`SECTION_ITEM_BASE_KEYS.downtimeCalc`). A translated list whose
  length differs from the base's becomes the base's own copy (`alignDowntimeOverlay`, the
  ADR 1112 D6 precedent). Without that, the positional restore skips the list, and a
  translation that added an industry would carry its own figures.
- The prerender describes the model in words.
- Nothing the reader enters leaves the page. The original site logged every calculation
  to its own collection; this port deliberately does not.

**D5 — `cta` background film.** `videoSrc` and `posterSrc` are paths on this site, under
the hero's ADR 1150 D3 rule. A film needs its poster: that is what a reduced-motion reader
sees. The film replaces the photo while set. It is muted, looping and `aria-hidden`, has
a pause control, and stays still under `prefers-reduced-motion`.

**D6 — logo strip: a `columns` layout, `logos`.** The first draft of this ADR said `marquee`
covered it. That was false. MEASURED on the port with real logos (transparent PNGs, about
160 px tall and 160–783 px wide):
- `marquee` draws picture items as 360 px bordered screenshot cards (the ADR 1037 app
  cards), so logos come out huge, boxed and cropped;
- `tiles` and `cards` ignore `imageToken`;
- `gallery` is a captioned figure grid.

A layout, not a new section type, because the item shape already exists: `columns[]`
items carry `imageToken`, required `alt` and a `safeLink` `href`. So the editor,
translation and erasure paths need nothing new.

The `logos` layout:
- every item must have a picture (a 400 on the base otherwise);
- up to 24 marks (`MAX.logos`; other layouts keep 16);
- renders one centred, wrapping row of bare marks, each at most 48 px tall with
  `object-fit: contain`, no card or border; a mark with a link is the link;
- `monochrome: true` (logos only) greys the marks and brings each to full colour on
  hover or focus;
- the prerender and markdown list the marks by alt text.

**D9 — hero `placement: 'cover'` (a correction to ADR 1150 D3).** On the port, every hero
sets its heading, paragraph and buttons over a full-bleed film or photo. The stock
options could not do that:
- a video hero was always the band, with the film above the copy (ADR 1150 D3);
- an image hero's `band`, `card` and `panel` placements all set the picture beside or
  above the copy.

`cover` joins `HERO_PLACEMENTS` and applies to `visual: 'image'` and `visual: 'video'`:
- the media fills the section (`object-fit: cover`, `min-block-size: min(80vh, 760px)`);
- the copy sits on it in the inverse tone;
- a scrim (the inverse background at 78% under the copy, never thinner than 55%) keeps
  the inverse ink at AA contrast whatever the picture shows;
- the buttons keep their inverse-tone styles;
- the film stays muted, decorative and pausable, and shows its poster under reduced
  motion.

The prerender and markdown are unchanged (copy, plus the alt text). Without `cover`, every
hero renders as before. The correction note is on ADR 1150 D3.

**D7 — `VITE_BRAND_PRICING_NAV`.** `off`, `false` or `0` removes the `/pricing` entry from
the public header and footer (the route still renders if visited). Anything else, unset
included, keeps today's behaviour. It is a brand build variable, like the other
`VITE_BRAND_*` presentation switches, because whether a site sells anything is a property
of the deployment. Inferring it from a feature toggle would hide Pricing on installs that
show it today.

*Bundle budget:* no raise needed after main merged; entry 130.5 kB. (Before that merge, D7 measured 9 B over the 131.0 kB entry budget, and a +9 B raise was briefly on this branch. It was reverted.)

**D8 — `--rule-control` fallbacks (bug).** The card form's fields
(`.fp-formcard__card .form-card …`) and eight rules in `designSections.css` and
`projectSimulator.css` used the optional ADR 0916 brand hook without its fallback. So on
every brand that does not set it, stock included, those fields drew no border (MEASURED:
computed `0px none` on a white-label contact page). All of them now read
`var(--rule-control, var(--rule))`. `brandHookTokens.test.ts` scans every stylesheet
under `src/` for a bare use.

**D10 — one button for a `columns` section.** Optional section-level `ctaLabel`
(≤ the label limit) and `ctaUrl` (the same safe-link rule as `cta.url`) on `data`. They are
both or neither: one without the other, or a link the rule refuses, is a 400 on the base.
An overlay may translate the label; the link is always the base's. These are distinct from
an item's own `ctaLabel`/`ctaUrl` on `columns[]`, which are unchanged. Every layout renders
it as ONE primary button (`CtaLink primary`, the cta section's class), centred under the
grid and above the `note`. The prerender emits a link before the note, and the markdown a
`[label](url)` line.

**D11 — `films.initialCount`.** Optional, a whole number 1–24, base-only (a layout setting, so an overlay never carries it). When it is smaller than the films shown (after any filter), the gallery shows that many and a "Load more" button that reveals the rest. Focus moves to the first newly shown film. The rest stay in the DOM with `hidden`. The prerender and markdown list every film, so crawlers and no-JS readers lose nothing. Unset, nothing changes. Found porting tgwna.com, whose galleries show 4 films first.

**Adopter fix — `authFrameSrc.test.ts`.** Found bringing up the first adopter (TGW). The
test's last assertion, `expect(frameSrc).not.toContain('firebaseapp.com')`, held only for the
showcase's custom auth domain. It contradicted the comment above it, and ADR 1021 D9, which
requires a default auth domain's exact origin (`https://<project>.firebaseapp.com`) in
`frame-src`. So every adopter on a default auth domain failed it. It now refuses only a
Firebase wildcard: `not.toMatch(/\*\.(?:firebaseapp\.com|web\.app)/)`.

## Alternatives weighed

- **YouTube's own embed with cookies.** Rejected: the nocookie host plus the facade means
  a visitor who never presses Play sends YouTube nothing.
- **An arbitrary `iframe` URL in `richText`.** Rejected: the CMS keeps content plain text,
  and an unbounded frame source is a phishing and tracking vector on a multi-tenant host.
  The allowlist is the operator's decision, not the author's.
- **Hard-coding the TGW model as defaults in `downtimeMath`.** Rejected: an estimator with
  one company's constants baked in is not a CMS block. The editor's starting model is an
  example the author replaces.
- **Hiding Pricing when billing is off.** Rejected: many installs show Pricing with
  billing off, so that would change every existing install.

## Implementation

| Phase | What | Tests |
|---|---|---|
| P1 | D1–D5 validators, prerender, markdown, share, VideoObject; renderer, editor, picker, 4-locale strings | `backend/typescript/test/adr1243-cms-site-port-blocks.test.ts`, `frontend/react/src/features/cms/__tests__/adr1243SitePortBlocks.test.tsx`, the section-html and section-markdown coverage goldens |
| P1 | D6 `logos` layout | both test files above, `describe('logo strip …')` |
| P1 | D9 cover hero | both test files, `describe('cover hero …')` (both arms + the scrim floor) |
| P1 | D7 brand flag | `frontend/react/src/chrome/__tests__/PublicShell.pricingNav.test.tsx` (off arm) and `PublicShell.adopterNav.test.tsx` (on arm, unchanged) |
| P1 | D11 films initialCount | both test files, `describe('films initialCount …')` (both players, unset arm, round trip, overlay, prerender lists all) |
| P1 | D10 columns button | both test files, `describe('columns section button …')` (every layout's render, both-or-neither, overlay) |
| P1 | D8 fallbacks | `frontend/react/src/styles/__tests__/brandHookTokens.test.ts` |

*Review correction (2026-12-14):* the upstream `firebase.json` `frame-src` now admits `https://www.youtube-nocookie.com`; before, D1/D2 films could not play on the showcase. The embed origins are deployment-specific, so they are documented (`WHITE-LABEL.md` §4, `DEPLOY.md`) rather than added. Base saves of `downtimeCalc`, `embed` and `films` answer an unknown key, a malformed item, an out-of-range figure, an unsafe link, or a bad `size`/`player` with a 400. Only an overlay or a stored re-validation drops such a value. A translation can no longer change `downtimeCalc.ctaUrl` or `embed.src`.

Operator note: a site that uses `embed` sets `OPENWOP_CMS_EMBED_ORIGINS` on the backend
and adds the same origins to its hosting `frame-src`. A site that uses YouTube films adds
`https://www.youtube-nocookie.com` to `frame-src`.

## Open questions

- [ ] Uploaded media (`/assets/:token`) as a film source once that route serves Range
      (the ADR 1150 D3 deferral still holds).
- [ ] A consent gate in front of the YouTube player for installs whose consent mode
      requires one. The facade already defers every request until Play.
