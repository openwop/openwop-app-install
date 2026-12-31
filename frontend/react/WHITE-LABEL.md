# White-labeling the app

This reference app (the React SPA behind `app.openwop.dev`) is designed to
be re-skinned and re-deployed under your own brand **without forking core
logic**. Brand identity is isolated into four small seams:

| Seam | What it controls | How you change it |
|---|---|---|
| Appearance (`/appearance`, superadmin) | Most of the identity below, **at runtime**: name, wordmark, logos, favicon, title, colors, fonts, theme, links | No rebuild; see [Brand settings: runtime or build](#brand-settings-runtime-or-build) |
| `VITE_BRAND_*` env vars | The **build-time defaults** for those strings + asset paths (first paint), plus the build-only settings: meta description, privacy link, app gate | Set env vars at build time (no code edit) |
| `src/brand/brand.css` | Brand **colors + typography** (CSS custom properties) | Uncomment + set tokens in one file |
| Asset files in `public/` | The icon mark / lockup image, and any custom favicon/font files you reference | Drop in replacements |

The stock build with no overrides renders the standard OpenWOP identity,
byte-for-byte. Everything below is opt-in.

> **Why not just edit `global.css`?** The editorial palette in
> `src/styles/global.css :root` is the app's base design system (see `DESIGN.md §2`); editing it
> forks the base. Re-brand in `src/brand/brand.css` instead — it loads *after*
> `global.css` and wins the cascade without touching the synced block.

---

## Brand settings: runtime or build

Most identity no longer needs a rebuild. A superadmin can set it **at runtime** in
**Appearance** (`/appearance`, under *Deployment & customization*; stored by the
backend app brand, ADR 0170/0171), and every visitor gets it after the page loads.
The `VITE_BRAND_*` variables in §1 are the **build-time defaults**: what the page
shows before that runtime identity arrives (first paint, crawlers, no-JS), and the
only source for the few settings Appearance does not hold.

| Setting | Runtime (Appearance, no rebuild) | Build-time variable | Notes |
|---|---|---|---|
| Product name, wordmark | yes | `VITE_BRAND_PRODUCT_NAME`, `VITE_BRAND_MARK_PRE/EMPHASIS/SUB` | |
| Tagline, site footer, app footer, instance name, assistant name | yes | `VITE_BRAND_TAGLINE`, `VITE_BRAND_FOOTER_TEXT`, `VITE_BRAND_APP_FOOTER_TEXT`, `VITE_BRAND_INSTANCE_NAME`, `VITE_BRAND_ASSISTANT_NAME` | |
| Icon mark, lockup (light and dark) | yes | `VITE_BRAND_MARK_SRC`, `VITE_BRAND_MARK_SRC_DARK`, `VITE_BRAND_LOCKUP_SRC`, `VITE_BRAND_LOCKUP_SRC_DARK` | `VITE_BRAND_LOGO_SRC` is a deprecated alias of the mark |
| Document title, favicon | yes, after load | `VITE_BRAND_DOCUMENT_TITLE`, `VITE_BRAND_FAVICON_SRC` | First paint and the browser tab before load use the build value. Set both if they must match from the first frame |
| Theme color, colors, typography, theme mode | yes | `VITE_BRAND_THEME_COLOR`, `VITE_BRAND_FONTS_HREF`, `VITE_BRAND_DEFAULT_THEME` (+ `src/brand/brand.css`) | The installable PWA manifest is stamped at BUILD time from name, mark and theme color, so a runtime change does not reach an already-installed app's manifest |
| Primary domain, home and repo links | yes | `VITE_BRAND_PRIMARY_DOMAIN`, `VITE_BRAND_HOME_URL`, `VITE_BRAND_REPO_URL` | |
| Shell meta description | **no** | `VITE_BRAND_DESCRIPTION` | Build only; it is what search results show |
| Privacy link target | **no** | `VITE_BRAND_PRIVACY_URL` | Build only; an app path such as `/p/privacy`, else `/privacy` |
| App gate | **no** | `VITE_BRAND_APP_GATE_MODE`, `VITE_BRAND_APP_GATE_PASSWORD` | Build only |
| Desktop / iOS shell identity | n/a | `clients/desktop/branding.json`, `clients/ios/project.yml` | Native build time; see §6 |
| Server identity (discovery, OpenAPI, prompts) | n/a | backend env, §4 | |

**A misspelled or unsupported `VITE_BRAND_*` name now fails the build** with the
name and the closest supported one (`VITE_BRAND_PRODUCT_NAM (did you mean
VITE_BRAND_PRODUCT_NAME?)`), instead of being ignored. The supported set is
`BRAND_ENV_KEYS` in `src/brand/defaults.ts`. **The compose pack forwards every one
of them** (`deploy/compose/docker-compose.yml` → `frontend.Dockerfile`): set them in
the `.env` beside the compose file. Before 2026-10-24 it forwarded only
`VITE_BRAND_PRODUCT_NAME`, so every other brand variable set for a compose build
was silently dropped.

*Not yet verified by a test:* outbound email branding, and a browser check of first
paint before and after the runtime identity loads (gap-closure plan S01-T3; open).

---

## 1. Rebrand the strings + assets (`VITE_BRAND_*`)

Set these as environment variables for the build — in
`.env.production`, a `.env.production.local` override, your CI, or on the
command line. Vite inlines `VITE_*` vars at **build time**, so you must
rebuild after changing them. Any var left unset falls back to the OpenWOP
default in `src/brand/defaults.ts`.

| Env var | Default | Controls |
|---|---|---|
| `VITE_BRAND_PRODUCT_NAME` | `OpenWOP` | Plain-text product name (prose) |
| `VITE_BRAND_MARK_PRE` | `Open` | Wordmark — text before the emphasis |
| `VITE_BRAND_MARK_EMPHASIS` | `WOP` | Wordmark — emphasized (italic) span; set empty to drop |
| `VITE_BRAND_MARK_SUB` | `workflow engine` | Wordmark — muted sub-label |
| `VITE_BRAND_TAGLINE` | `workflow engine` | Short descriptor |
| `VITE_BRAND_FOOTER_TEXT` | *(blank)* | The public site's footer line. Until 2026-12-29 the signed-in app showed it too; set the next key to keep a line there |
| `VITE_BRAND_APP_FOOTER_TEXT` | *(blank)* | The signed-in app's footer line, before the privacy link |
| `VITE_BRAND_ASSISTANT_NAME` | `OpenWOP` | Name the in-app AI assistant refers to itself by |
| `VITE_BRAND_MARK_SRC` | `/OpenWOP.svg` | Square icon mark for the sidebar header + PWA manifest (path under `public/` or a URL) |
| `VITE_BRAND_LOCKUP_SRC` | *(blank)* | Optional full lockup asset for marketing/brand surfaces; not rendered by the default sidebar |
| `VITE_BRAND_LOGO_SRC` | `/OpenWOP.svg` | Deprecated alias for `VITE_BRAND_MARK_SRC` (kept so existing forks keep working) |
| `VITE_BRAND_FAVICON_SRC` | *(inline SVG)* | Favicon — a URL or `data:` URI |
| `VITE_BRAND_DOCUMENT_TITLE` | `workflow-engine — OpenWOP Reference UI` | Browser tab `<title>` |
| `VITE_BRAND_DESCRIPTION` | *(OpenWOP reference-app sentence)* | Shell `<meta name="description">` — search results and link previews before a page applies its own SEO |
| `VITE_BRAND_FONTS_HREF` | *(Google Fonts triple)* | Web-font stylesheet `<link href>` |
| `VITE_BRAND_PRIMARY_DOMAIN` | `app.openwop.dev` | Domain shown in the privacy disclosure |
| `VITE_BRAND_INSTANCE_NAME` | `OpenWOP` | Workspace / instance name shown in the sidebar chrome |
| `VITE_BRAND_HOME_URL` | `https://openwop.dev/` | "Learn more" link (privacy footer) |
| `VITE_BRAND_PRIVACY_URL` | `/privacy` | Where the app's own "Privacy" links go (footers, demo banner, visitor-consent banner). An app path, e.g. `/p/privacy` for a CMS policy page; anything else falls back to `/privacy`. When it names another page, the app itself redirects `/privacy` there (`privacyRedirect`), so no edge rule is needed. That page is the adopter seam for the policy's title, body, contact address and effective date: author them in the CMS. To keep the visitor's analytics choices, render `VisitorConsentChoices` on it |
| `VITE_BRAND_CONSENT_CLEARANCE` | *(unset: pad)* | `off` = while the visitor-consent banner shows, the page gets no bottom padding, so its height does not change and the banner lies over the page foot until closed (ADR 1153 D5). Unset, the page is padded by the banner's height so its end can scroll clear |
| `VITE_BRAND_CONSENT_FOOTER` | *(unset: panel)* | `link` = the footer's "Privacy choices" is a link to the built-in `/privacy` page's `#privacy-choices` section instead of reopening the banner (ADR 1153 D7). Applies only while `VITE_BRAND_PRIVACY_URL` is unset (`/privacy`); with another privacy page it stays the button. An adopter policy page can render the same section with `VisitorConsentChoices` |
| `VITE_BRAND_APP_HOME_PATH` | `/dashboard` | Where a signed-in visitor lands: "Open app" on the public site, the app shell's `/`, and the canvas editor's exit after a delete. An in-app route such as `/decktalk`: one leading `/`, no `//`, backslash, whitespace, scheme, query or fragment, else `/dashboard`. At navigation time it must also be a registered workspace route, or a `site` route that requires sign-in (`auth` `required`, the default; a white-label's own signed-in desk), whose feature is on and unlocked for the visitor, else `/dashboard`. When set, "Open app" goes through the reserved `/open-app` entry, which does that check; `/open-app` itself is not a valid value. The sidebar's Dashboard link is unchanged |
| `VITE_BRAND_PRICING_NAV` | on | `off` (or `false`, `0`) removes the `/pricing` link from the public header and footer, for a site that sells nothing (ADR 1243 D7). The route still renders if visited. Anything else, unset included, keeps the link |
| `VITE_BRAND_SITE_PUBLIC_MENU` | *(retired)* | No effect since ADR 1213: the site-tier pages (`SiteShell`) and the public pages (`PublicShell`) render the same header, with the grouped menu and theme and language in its closing row. Still accepted, so a build that sets it is not refused; delete it when convenient. |
| `VITE_BRAND_REPO_URL` | `https://github.com/openwop/openwop` | Source-repo link (privacy footer) |
| `VITE_BRAND_THEME_COLOR` | `#1a1a17` | PWA manifest + mobile browser chrome color |
| `VITE_BRAND_DEFAULT_THEME` | `system` | Initial app theme when the visitor has not chosen one (`system`, `light`, or `dark`) |
| `VITE_BRAND_APP_GATE_MODE` | `none` | App-wide pre-render gate (`none`, `password`, or `sign-in`) — see the security caveat below |
| `VITE_BRAND_APP_GATE_PASSWORD` | *(blank)* | Password value for AppGate when `mode=password` |

> **AppGate `password` mode is demo friction, NOT authentication.** The
> password is a `VITE_*` var, so it is inlined in plain text into the shipped
> JS bundle (anyone can read it from the source), and the unlock is a
> client-side localStorage flag — the backend API stays reachable without it.
> Use it to keep a public demo URL semi-private. For real protection use
> `mode=sign-in` (Firebase Auth) **plus** a backend auth posture
> (`OPENWOP_DEPLOY_POSTURE=auth`), or front the whole deployment with your
> own access control (IAP, VPN, basic auth at the proxy).

### Enterprise lockdown recipe (SHELL-1)

The public demo deliberately ships `mode=none` (anonymous cookie tenancy so
evaluators land straight in the app). An enterprise / white-label install
locks the deployment down with **three settings together** — each covers a
different layer, and none substitutes for the others:

| Layer | Setting | What it does |
|---|---|---|
| SPA shell | `VITE_BRAND_APP_GATE_MODE=sign-in` (frontend build env) | The app renders the Firebase sign-in gate before any UI; identity is mandatory from the first paint |
| Backend API | `OPENWOP_DEPLOY_POSTURE=auth` (Cloud Run env) | Managed-tier turns require a signed-in identity server-side — the API is protected even for callers that bypass the SPA |
| Identity | Firebase Auth providers; enterprise SSO via SAML/SCIM (ADR 0002, RFC 0050) | Who can sign in at all; SCIM keeps membership in sync with your IdP |

Then govern *what signed-in members can do* with roles (ADR 0006): built-in
`viewer`/`editor`/`admin`/`owner`, plus custom roles (protocol scopes only)
managed under **Organizations → Members / Roles**. Admin-tier pages enforce
this in the shell too (ADR 0203).

Do NOT use `mode=password` for a production install — see the caveat above
(bundle-inlined secret, client-side unlock, API stays open). If you need
network-perimeter protection as well, front the deployment with IAP/VPN/proxy
auth — the app gate is an application-layer control, not a network one.

**Example `.env.production.local`:**

```dotenv
VITE_OPENWOP_BASE_URL=/api
VITE_BRAND_PRODUCT_NAME=Acme Flow
VITE_BRAND_MARK_PRE=Acme
VITE_BRAND_MARK_EMPHASIS=Flow
VITE_BRAND_MARK_SUB=automation
VITE_BRAND_ASSISTANT_NAME=Acme Flow
VITE_BRAND_DOCUMENT_TITLE=Acme Flow — Workflow Automation
VITE_BRAND_MARK_SRC=/acme-mark.svg
VITE_BRAND_LOCKUP_SRC=/acme-lockup.svg
VITE_BRAND_PRIMARY_DOMAIN=flow.acme.example
VITE_BRAND_INSTANCE_NAME=Acme Workspace
VITE_BRAND_HOME_URL=https://acme.example/
VITE_BRAND_REPO_URL=https://github.com/acme/flow
VITE_BRAND_DEFAULT_THEME=light
```

### Swapping the icon mark, lockup + favicon

1. Drop a **square icon mark** into `public/` (e.g. `public/acme-mark.svg`) and
   set `VITE_BRAND_MARK_SRC=/acme-mark.svg`. This is the asset used in the
   28×28 sidebar slot and the generated PWA manifest.
2. If you also have a full wordmark/lockup asset, drop it into `public/` and set
   `VITE_BRAND_LOCKUP_SRC=/acme-lockup.svg`. The stock sidebar renders the text
   wordmark from `VITE_BRAND_MARK_PRE/EMPHASIS/SUB`, so do **not** point the
   square mark at a full lockup or the brand will appear twice.
3. For the favicon, either set `VITE_BRAND_FAVICON_SRC` to a `/`-rooted
   path of a file in `public/`, or paste a `data:` URI inline.
4. The header mark's `alt` is intentionally empty + `aria-hidden` — the
   adjacent wordmark already names the product to screen readers, so the
   image is decorative. Keep it that way to avoid double-announcing.

### Brandable-surface checklist + the pre-deploy guard

Every surface that carries the OpenWOP identity, with the var/file to override
it. A forgotten field ships OpenWOP branding silently — so run the guard below.

| Surface | Override |
|---|---|
| Product name / wordmark | `VITE_BRAND_PRODUCT_NAME`, `VITE_BRAND_MARK_PRE/EMPHASIS/SUB` |
| Header icon mark | `VITE_BRAND_MARK_SRC`, dark variant `VITE_BRAND_MARK_SRC_DARK` (+ drop the square SVG in `public/`; `VITE_BRAND_LOGO_SRC` remains a deprecated alias) |
| Optional full lockup | `VITE_BRAND_LOCKUP_SRC`, dark variant `VITE_BRAND_LOCKUP_SRC_DARK` (+ drop the lockup SVG in `public/`) |
| **Favicon** | `VITE_BRAND_FAVICON_SRC` (commonly missed → ships the OpenWOP "O") |
| PWA manifest + mobile `theme-color` | `VITE_BRAND_THEME_COLOR` (the `manifest.webmanifest` is auto-stamped at build from product name + icon mark + this color — no hand-authored manifest) |
| Document `<title>` | `VITE_BRAND_DOCUMENT_TITLE` |
| **Shell meta description** | `VITE_BRAND_DESCRIPTION` (commonly missed → search results describe the OpenWOP reference app) |
| Tagline / footer / assistant name | `VITE_BRAND_TAGLINE`, `VITE_BRAND_FOOTER_TEXT`, `VITE_BRAND_ASSISTANT_NAME` |
| Domain / home / repo links | `VITE_BRAND_PRIMARY_DOMAIN`, `VITE_BRAND_HOME_URL`, `VITE_BRAND_REPO_URL` |
| Fonts | `VITE_BRAND_FONTS_HREF` |
| Instance / workspace label | `VITE_BRAND_INSTANCE_NAME` |
| Default theme | `VITE_BRAND_DEFAULT_THEME` |
| App gate config | `VITE_BRAND_APP_GATE_MODE`, `VITE_BRAND_APP_GATE_PASSWORD` |
| **Privacy link target** | `VITE_BRAND_PRIVACY_URL` (commonly missed → Privacy links go to the stock `/privacy` page) |
| Colors / type | `src/brand/brand.css` (§2 below) |
| Backend / Firebase config | a scrubbed `.env.production` — start from **`.env.production.example`**, never the upstream's `.env.production` (it points at the steward's backend) |

**Verify before you ship** — after `npm run build`, run the guard from the repo
root; it fails if any OpenWOP default leaked into your bundle:

```sh
( cd frontend/react && npm run build )
bash scripts/check-branding.sh frontend/react/dist
```

(The guard is a *fork* tool — the upstream OpenWOP build legitimately carries
these strings, so it's expected to report leaks there.)

The instance-name check reads `dist/brand-info.json`, which the build emits
from the resolved brand (the same resolver that renders the sidebar) — so run
it against a dist produced by the current tree; a dist without that file is a
hard error rather than a pass. The stock defaults compile into every bundle
whether or not you override them, which is why that check cannot be a grep.

The same run also scans the **native shells'** white-label configs
(`clients/desktop/branding.json` + builder identity, `clients/ios/project.yml`)
so a rebranded web app can't silently ship desktop/iOS artifacts under the
OpenWOP identity — see §6. Skip that half with
`OPENWOP_SKIP_SHELL_BRANDING=1` if you don't ship the shells.

---

## 2. Rebrand the colors + typography (`src/brand/brand.css`)

Open `src/brand/brand.css` — it ships empty (all tokens commented). Set
only the tokens you want to change; everything else inherits the stock
palette. In most cases you only need `--clay` (the accent) and maybe
`--paper` / `--ink`: the accent's alpha variants re-tint themselves from
`--clay` via `color-mix`.

```css
:root {
  --clay:   #2563eb;        /* your brand accent — buttons, links, active nav */
  --paper:  #ffffff;        /* page background */
  --ink:    #0f172a;        /* primary text */

  --serif:  "Fraunces", Georgia, serif;       /* headings + wordmark */
  --sans:   "Inter", system-ui, sans-serif;   /* body + UI */
}
```

If you change the font families, also point `VITE_BRAND_FONTS_HREF` at a
stylesheet that actually loads them (or self-host the fonts and reference
your own CSS), or the families won't render.

**Token catalog** (see the comments in `brand.css` for the full set):
`--clay`, `--paper`, `--paper-2`, `--ink`, `--ink-2`, `--ink-3`, `--rule`
(palette); `--serif`, `--sans`, `--mono` (type); `--color-success`,
`--color-warning`, `--color-danger`, `--color-ai` (functional status —
keep legible on your `--paper`); `--color-flag-*`, `--color-trace-*`
(registry/trace category accents).

**Front-page tokens** (ADR 0920 — the public CMS site; set them in the same
`:root` block of `brand.css`, defaults live in `src/styles/global.css`):
`--fp-em-style` (heading emphasis), `--fp-eyebrow-font`, `--fp-eyebrow-color`,
`--fp-btn-radius`, `--fp-hero-title-size` (default `clamp(40px, 7vw, 82px)`)
and `--fp-hero-title-max-width` (default `540px`; the title's measure on wide
screens — it goes full width under 900px). The two hero-title tokens size the
default hero; the run, film and plan hero variants set their own title size.

**Site style tokens** (ADR 1096 — the public CMS site's surfaces; set them in the
same `:root` block of `brand.css`). Each is unset by default, so the stock look
holds until you set it. Together they turn the filled, rounded, shadowed default
into a flat, editorial one:

| Token | Styles | Stock look | Flat example |
|---|---|---|---|
| `--site-shell-max` | Content width | `1140px` | `1240px` |
| `--site-section-pad` | Section padding, top and bottom | `calc(var(--space-6) * 2.25)` | `88px` |
| `--site-section-rule` | The border between sections | `1px solid var(--rule)` | `0` |
| `--site-card-bg` | Plan, panel, tile, FAQ and design-section card fill | `var(--paper)` | `transparent` |
| `--site-card-border` | Their border | `1px solid var(--rule)` | `1px solid var(--rule-2)` |
| `--site-card-radius` | Their corners | `var(--radius)` or `var(--radius-lg)` | `2px` |
| `--site-card-shadow` | The form card's shadow | a deep drop shadow | `none` |
| `--site-card-raise-shadow`, `--site-card-raise-lift` | The highlighted plan's shadow and lift | glow, `-12px` | `none`, `0` |
| `--site-media-radius` | Photo and screenshot corners | `var(--radius-lg)` | `8px` |
| `--site-hero-image-opacity`, `--site-hero-image-mask` | The photo hero's picture: opacity and fade | `0.82`, a left-edge fade | `1`, `none` |

---

## 3. What you can vs. can't (yet) change cleanly

| ✅ Clean seam | ⚠️ Needs manual review |
|---|---|
| Product name, wordmark, footer, assistant persona | The **privacy page** (`src/PrivacyPage.tsx`) — its domain/URLs are tokenized, but the cookie name, retention windows, Cloud Run specifics, and steward contact are deployment/legal content you should rewrite for your service |
| Icon mark, optional lockup, favicon, document title, fonts, instance name, default theme | The **in-memory host banner** (`src/builder/InMemoryHostBanner.tsx`) — "anonymous / resets after 24h" copy is tied to the in-memory deployment mode; review if you run a persistent backend |
| Accent + surface palette, typography, status/trace colors | Backend-set strings (e.g. the `openwop.session` cookie name) live in the server, not this SPA |
| Privacy domain + home/repo links | `package.json` `name`/`description` — internal, not user-facing; rename if forking |

### Your own chrome on chosen public pages (#6288)

To show a page under your customer's name, with no product menu, nav,
Pricing link or wordmark (for example the signing page, a shared link, or a
public form), declare a `publicChrome` entry on one of your frontend features
(`src/features/registry.ts`, beside `publicRoutes`):

```ts
const FirmHeader = lazy(() => import('./FirmHeader.js'));
const FirmFooter = lazy(() => import('./FirmFooter.js'));

export const myFeature: FrontendFeature = {
  id: 'my-feature',
  routes: [],
  publicChrome: [{
    match: (p) => /^\/(sign|shared|f)\//.test(p),
    Header: FirmHeader,
    Footer: FirmFooter,
  }],
};
```

`Header` renders inside the shell's `<header>` and `Footer` inside its
`<footer>`; keep both `lazy(...)`, because the declaration ships in the first
download. The skip link, the page body, page actions and a legal row always
stay. The legal row is the privacy link (`VITE_BRAND_PRIVACY_URL`), plus
"Privacy choices" when `VITE_BRAND_CONSENT_FOOTER=link`. Two declarations may
not claim the same path: `chrome/__tests__/publicChrome.test.tsx` fails if they
do. Pages no declaration matches keep the stock chrome.

Vendor brand marks (the Google `g` and GitHub octocat in the sign-in
buttons) are **never re-colored** — they must render in their canonical
fills per `DESIGN.md §8`. Don't theme them.

---

## 4. Backend (server) white-labeling

The backend follows the same principle: **no brand string is hard-coded into a
default that a white-label host would have to override.** Seed *content* lives
in data files, and the runtime fallbacks are brand-neutral. Configure via env
(all preserve-on-update — use an incremental `gcloud run services update`, not
`--set-env-vars`, so you don't wipe other secrets/config):

| Env var | Default | Controls |
|---|---|---|
| `OPENWOP_SERVICE_NAME` | `openwop-workflow-engine` | Service name in `/.well-known/openwop` + the OpenAPI `info.title` |
| `OPENWOP_SERVICE_DESCRIPTION` | `An OpenWOP-compatible workflow and agent orchestration host.` | OpenAPI `info.description` (brand-neutral by default — no marketing URL) |
| `OPENWOP_SERVICE_VENDOR` | `openwop-app` | `service.vendor` in `/.well-known/openwop` — set this so your discovery doc doesn't advertise the reference-sample vendor tag |
| `OPENWOP_CMS_EMBED_ORIGINS` | none | The https origins a CMS `embed` section may frame (comma- or space-separated; ADR 1243 D3). **Keep it in step with `firebase.json`'s app `frame-src`:** every origin listed here must also be in `frame-src`, or the browser blocks the frame the server allowed. Nothing checks the two against each other, because they are set in different places (backend env, hosting config). |
| `OPENWOP_MANAGED_SYSTEM_PROMPT` | *(brand-neutral generic assistant prompt)* | Grounding prompt for the managed "try it free" chat tier. **The code fallback is generic** — set this to your own grounding (the reference deploy supplies the OpenWOP blurb here) |
| `OPENWOP_DEMO_MODE` | `false` | **Demo-deployment switch.** Off (the default) = production-grade clean: NO auto-seed, NO synthetic `__showcase__` data — a fresh install boots empty, every surface reads only the tenant's own real data. Set `true` only for a public showcase (e.g. app.openwop.dev), which boot-seeds the showcase tenant + lets dashboards fall back to it — that data is BADGED illustrative in the UI. |
| `OPENWOP_DEMO_SEED_ENABLED` | `true` (OFF by default under `OPENWOP_DEPLOY_POSTURE=auth` — opt-in, DUR-3/ADR 0195) | Whether explicit, user-triggered seeding (the `/example-data` dashboard + "Load example data" actions) is available at all. Set `false` to remove the capability entirely; set `true` to enable it in the `auth` posture. Independent of `OPENWOP_DEMO_MODE`. |
| `OPENWOP_DEPLOY_POSTURE` | `cookie-per-visitor` | Backend auth posture: `bearer-shared`, `cookie-per-visitor`, or `auth` |
| `OPENWOP_MANAGED_ANON_SIGNIN_REQUIRED` | *(derived)* | Optional override for the managed free-tier sign-in wall (`true`/`false`); demo postures allow anon by default, `auth` requires sign-in |
| `OPENWOP_MANAGED_DAILY_TOKEN_CAP` | `150000` | The FREE managed-tier allowance per member per day (input + output), spent before plan credits and paid balance (ADR 0821). The default fits one Pair Canvas first draft (64–140k tokens, measured); it was `50000`, smaller than one draft (ADR 0773 G-10e). **If you sell AI credits, this is what each member gets free every day** — lower it to taste. On cookie-per-visitor deploys it is per visitor, so pair it with the global cap below |
| `OPENWOP_MANAGED_GLOBAL_DAILY_TOKEN_CAP` | *(unset = off)* | Operator spend backstop: total managed-tier tokens per day across ALL tenants. **Set this on any login-free public demo** — the per-tenant cap alone is evadable on cookie-per-visitor deploys (every fresh cookie jar is a fresh anon tenant) |
| `OPENWOP_SESSION_COOKIE_NAME` | `__session` | Session cookie name (already un-branded; Firebase Hosting requires `__session`) |
| `OPENWOP_VAPID_SUBJECT` | `mailto:admin@openwop.dev` | Web-push contact (RFC 8030) |
| `OPENWOP_AUTHORIZATION_ENFORCEMENT` | `false` | **Turn ON for multi-member workspaces (ADR 0015).** When `true`, the protocol surface (runs/artifacts) fail-closes on each member's RFC 0049 role scopes and the host advertises `capabilities.authorization`. Leave off for the single-user demo; set `true` for a real B2B deployment so shared-workspace roles are enforced on the wire. |
| `OPENWOP_SUPERADMIN_TENANTS` | *(unset)* | CSV of tenant ids that may administer **feature toggles** (the platform/back-office plane). Out-of-band by design — NOT self-service, distinct from a workspace's own owner/admin. Leave unset unless you operate the instance. |

### Onboard your team — B2B workspaces (ADR 0015)

A self-hosted instance is multi-tenant by **workspace**: the workspace is the
isolation boundary (the tenant), a user can belong to several, and a role
(`viewer` / `editor` / `admin` / `owner`) is assigned per workspace. A solo user
gets a personal workspace automatically; a company shares one workspace.

For a team deployment:

1. **Require sign-in + enforce roles.** Set `OPENWOP_DEPLOY_POSTURE=auth`,
   `OPENWOP_DEMO_MODE=false`, and `OPENWOP_AUTHORIZATION_ENFORCEMENT=true` (plus
   the OIDC + `OPENWOP_BYOK_KMS_KEY` + `OPENWOP_STORAGE_DSN` config that `auth`
   posture requires).
2. **First user creates the company workspace.** After signing in, use the
   sidebar workspace switcher → **+ New workspace…**; the creator becomes its
   `owner`.
3. **Invite the team.** Switch into the workspace, then add members under
   **Organizations** (`/orgs`) with the role each should hold; or send an
   email invitation (it binds the accepting user as a member).
4. **Members switch in.** Each teammate signs in and selects the shared
   workspace from the switcher; their role gates what they can do. A non-member
   cannot enter (membership-gated, fail-closed).

Personal workspaces stay private (the owner is implicit); only shared workspaces
are role-governed. See `docs/adr/0015-workspace-as-tenant-b2b.md`.

### Example data

The example seed runs through `seedEverything(tenant)` and currently covers the
registered stock domains: user-agent inventory, roster, boards, cards,
schedules, and org chart. The persona content (the ten example personas — Ava, Felix, … Iris, Ezra), boards, cards,
schedules, and org-chart positions live in
**`backend/typescript/src/host/seed-data/exampleAgents.json`** — the
brand-authoring surface. Edit that JSON to ship your own example content (it's
type-checked at build time and bundled into the image), or leave it unseeded.
**A clean install boots empty by default** (`OPENWOP_DEMO_MODE` off): nothing is
auto-seeded, and example data is loaded only on demand from `/example-data`. The
silent auto-seed-on-page-load fires **only** when the host advertises
`demoMode: true` (the public showcase), so a white-label deploy never seeds
behind the user's back. Workforces follow the same data file —
**`seed-data/workforces.json`**, where each entry's `historyRunCount` controls
how much synthetic history (if any) it ships. Each
persona also takes an optional
**`autonomyLevel`** (`"auto"` default, `"guided"`, or `"review"`): a `review`
persona ships in "agents propose, humans dispose" mode — its heartbeat queues
a proposal to the approval inbox rather than running it; a `guided` persona
runs routine picks immediately but proposes when the picked card is
**high priority** (the stock seed ships **Devon** guided). This field is
host-extension ONLY — never serialize it onto the normative
`/agents/roster` response (`agent-roster-entry.schema.json` is
`additionalProperties: false`; leaking it fails conformance). The stock seed
ships **Nora** in
`review` so the approval flow is demonstrable out of the box). See
[`seed-data/SEEDING.md`](../../backend/typescript/src/host/seed-data/SEEDING.md).

> **Protocol identifiers are NOT branding** and must stay: `core.openwop.*`
> capability IDs, `/.well-known/openwop`, the `x-openwop-device-token` header,
> and `anon:`/`user:` tenant prefixes are the OpenWOP wire
> protocol your host implements — not a product name. Leave them as-is.
> (`Capabilities-Etag` used to be on this list; it was a v1 header, and major 2
> uses the standard `ETag` — ADR 0812.)

### Note for the reference `app.openwop.dev` deploy

Because the managed system-prompt fallback is now brand-neutral, the reference
deployment should set `OPENWOP_MANAGED_SYSTEM_PROMPT` to retain its OpenWOP
grounding blurb (incremental env update, no rebuild needed).

### Video sections and the media origin (ADR 0843)

A CMS **Video** section plays a film you host yourself: the editor takes an
`https://` URL for the `.mp4`, the poster and (optionally) an English `.vtt`
captions file, and nothing downloads until a visitor presses play. The
browser's Content-Security-Policy decides which origins those files may come
from. The shipped `firebase.json` allows `media-src` and `img-src` from
`'self'` and `https://openwop.dev` only, so a film hosted elsewhere is blocked
until you add **your** media origin to both directives in your own
`firebase.json` (for example `media-src 'self' data: blob: https://media.example.com`).
Add only the origins you serve from; never widen it to `https:`. A cross-origin
captions file also needs your media host to send `Access-Control-Allow-Origin`
for it (the player reads it with `crossorigin="anonymous"`).

The seeded **White label** page (`/p/white-label`, two openwop.dev films) is
created only when `OPENWOP_DEMO_MODE=true`, so a clean install never shows it.

### Optional feature bundles (off by default)

Some product areas ship **off** so a white-label install starts lean: **CRM**,
**Strategy**, **Priority matrix** and **Advisory board** (ADR 0892). For CRM: its sidebar group, routes and API stay hidden until you turn the
`crm` toggle on. Enable it as a super admin in **Admin → Feature toggles**, either
globally or for one workspace. Features that build on CRM (CSM, Email, Commerce,
Territories, Job search) need it on first. Upgrading an install that already has
CRM data keeps CRM on automatically (app migration 23).

---

## 5. Build + deploy your white-label instance

The app is **two independent deploys** — backend (Cloud Run) and frontend
(Firebase Hosting). Full recipe + prerequisites in
[`../../DEPLOY.md`](../../DEPLOY.md); the white-label-relevant steps:

1. **Backend** (unchanged by re-branding — deploy first so new SPA calls
   resolve):

   ```sh
   gcloud run deploy <your-backend> --source . \
     --region <region> --project <project> --quiet
   ```

2. **Frontend** — build with your brand env in place, then deploy:

   ```sh
   ( cd frontend/react && npm run build )   # reads .env.production[.local]
   firebase deploy --only hosting:<target> --project <project>
   ```

   The production build **aborts** unless `VITE_OPENWOP_BASE_URL` is set
   and non-default (guards against shipping a localhost-pointed bundle).

3. **Point the backend at your SPA shell.** `firebase.json` rewrites `/` to the
   BACKEND, not to the static shell — the root is server-rendered so the landing
   page can be CMS-driven. The backend fetches the shell from Hosting, so it
   needs the URL:

   ```sh
   gcloud run services update <your-backend> --region <region> --project <project> \
     --update-env-vars="OPENWOP_SPA_SHELL_URL=https://<your-site>.web.app/app-shell.html"
   ```

   Skip this and `/` returns a 404 reading *"No SPA shell is configured on this
   host."* — while every in-app route (`/chat`, your feature routes) serves
   correctly from the `**` rewrite, which makes it look like a broken deploy
   when it is one missing variable. Note the build emits **`app-shell.html`**,
   not `index.html`; `dist/` having no `index.html` is expected.

4. **Verify**: load the page and confirm the tab title, header wordmark,
   icon mark, and footer all show your brand; `curl https://<your-domain>/`
   should reference the same `assets/index-<hash>.js` your local `dist/`
   just built. Check `/` AND one in-app route — they are served by different
   rewrites and fail independently.

---

## 6. The native shells (desktop + iOS) — included in the bundle

The white-label bundle ships the native clients too:
**[`clients/desktop/`](../../clients/desktop/README.md)** (Electron) and
**[`clients/ios/`](../../clients/ios/README.md)** (SwiftUI + WKWebView). Both
are thin shells that load your host origin's **server-served SPA** — so a
shell pointed at your deployment automatically shows your `VITE_BRAND_*` +
`brand.css` branding with zero shell work. What the shells brand themselves is
only the **pre-connection chrome** (the "connect to host" screen, native menu,
app name/icon), via a seam that mirrors this document's vocabulary:

| Shell | Where the knobs live | Recipe |
|---|---|---|
| Desktop | `clients/desktop/branding.json` → `npm run apply-branding` + `tools/make-icon.js` | `clients/desktop/README.md` § White-labeling |
| iOS | `clients/ios/project.yml` (`OWP*` Info.plist keys) → `xcodegen generate` | `clients/ios/README.md` § White-labeling |

Both shells run in one of two **postures** (ADR 0291):

- **`demo`** (stock) — the setup screen offers a one-click hosted-demo
  connect (`demoHost`, default `app.openwop.dev`) plus free host entry.
- **`enterprise`** — every demo affordance is removed; set `lockedHost`
  (`OWPLockedHost` on iOS) to pin the shell to your company origin: the setup
  screen and "Change Server" disappear entirely, and a stale saved host can
  never unpin it. Pair with the SHELL-1 lockdown above
  (`VITE_BRAND_APP_GATE_MODE=sign-in` + `OPENWOP_DEPLOY_POSTURE=auth` + your
  IdP) — the shell inherits the sign-in gate because it renders your SPA.

## File map

| File | Role |
|---|---|
| `src/chrome/features.tsx` | **The feature manifest** — declare your pages once (`{path, element, tier: workspace\|admin, chrome, nav}`); routes, the two-tier nav (workspace rail + Admin console), width rules, and the ⌘K catalog all derive. A fork re-shapes the whole IA in this one file |
| `src/chrome/AdminLayout.tsx` | The admin tier's embedded collapsible rail (pathless layout route; deep links unchanged) |
| `src/brand/defaults.ts` | Default brand values + `VITE_BRAND_*` → field mapping (pure data; shared by client + Vite plugin) |
| `src/brand/brand.ts` | Client-resolved `brand` singleton (layers `import.meta.env` over defaults) |
| `src/brand/BrandMark.tsx` | The header icon mark + wordmark component |
| `src/brand/brand.css` | The color/type override layer (loads after `global.css`) |
| `vite.config.ts` → `openwop-brand-html` | Stamps title/favicon/fonts into `index.html` at build time |
