/**
 * White-label brand defaults — the single source of truth for every
 * brand/identity *string and asset path* in the reference app.
 *
 * This module is intentionally PURE DATA: no `import.meta.env`, no
 * `process.env`, no React. That keeps it importable from two very
 * different contexts:
 *   - the client (`brand.ts`), which layers `VITE_BRAND_*` env
 *     overrides on top of these defaults at build time, and
 *   - the Vite config (`vite.config.ts` → `brandHtmlPlugin`), which runs
 *     in Node at build time to stamp the document title / favicon /
 *     fonts link into `index.html`.
 *
 * To re-brand WITHOUT editing TypeScript, set the matching `VITE_BRAND_*`
 * environment variable (see `WHITE-LABEL.md`). Editing the values here is
 * only for forks that want to change the *shipped* default identity.
 *
 * Colors and typography are NOT configured here — they live in CSS
 * custom properties. Override them in `src/brand/brand.css`, which loads
 * after `global.css` and wins the cascade. (The editorial palette in
 * `global.css :root` is the app's base design system per DESIGN.md §2 and
 * MUST NOT be edited for a re-skin — override in `brand.css` instead.)
 */

export interface BrandConfig {
  /** Plain-text product name. Used in prose, the assistant persona, etc. */
  productName: string;
  /**
   * The three-part wordmark rendered in the header. The default
   * "Open<em>WOP</em> workflow engine" splits into pre/emphasis/sub so a
   * re-brand can emphasize a different syllable (or set `emphasis` empty).
   */
  brandMark: { pre: string; emphasis: string; sub: string };
  /** Short descriptor; rendered as the header sub-label by default. */
  tagline: string;
  /** The public site's footer line. */
  footerText: string;
  /** The signed-in app's own footer line (ADR 1107 D4); empty shows none. */
  appFooterText: string;
  /** ADR 1062 D5 — the grouped footer's copyright line (the brand's
   *  `chromePolicy.customCopyright`); absent = the generated "© year name". */
  customCopyright?: string;
  /** Name the in-app AI assistant refers to itself / the product by. */
  assistantName: string;
  /** Square icon mark used in the sidebar header and PWA manifest. */
  markSrc: string;
  /** Dark-mode variant of the mark (ADR 0510 §6, additive). Empty = use markSrc. */
  markSrcDark: string;
  /** Optional full lockup asset for marketing/brand surfaces. */
  lockupSrc: string;
  /** Dark-mode variant of the full lockup. Empty = use lockupSrc. */
  lockupSrcDark: string;
  /** @deprecated Use `markSrc`; retained as a compatibility alias. */
  logoSrc: string;
  /** Favicon — a URL or `data:` URI. Build-time only (stamped into HTML). */
  faviconSrc: string;
  /** `<title>` of the document shell. Build-time only. */
  documentTitle: string;
  /** `<meta name="description">` of the document shell (ADR 0824 D6) — what a
   *  search result or link preview shows before any page applies its own SEO.
   *  Build-time only. */
  description: string;
  /** Web-font stylesheet `<link href>`. Build-time only. */
  fontsHref: string;
  /** Primary deployment domain — surfaced in the privacy disclosure. */
  primaryDomain: string;
  /** User-facing deployment/workspace name, shown in the app chrome. */
  instanceName: string;
  /** "Learn more" home URL (privacy footer). */
  homeUrl: string;
  /** Source-repository URL (privacy footer). */
  repoUrl: string;
  /** PWA manifest + mobile-chrome `theme-color`. Build-time only. */
  themeColor: string;
  /** Initial theme when the user has not chosen a local override. */
  defaultTheme: 'system' | 'light' | 'dark';
  /** Reserved for the AppGate primitive; default keeps the app ungated. */
  appGate: { mode: 'none' | 'password' | 'sign-in'; password: string };
  /** Where a signed-in visitor lands in the app: "Open app" on the public site
   *  and the app shell's `/`. An in-app path; see `appHomePath()` for what is
   *  accepted. Build-time only. */
  appHomePath: string;
  /** RETIRED by ADR 1213 D1: no effect. Both public shells now render the one
   *  site header with its grouped menu. The key stays readable so a build that
   *  still sets `VITE_BRAND_SITE_PUBLIC_MENU` (or copies the example env file) is
   *  not refused as an unknown brand variable. */
  sitePublicMenu: boolean;
  /** ADR 1243 D7 — whether the public header and footer carry the `/pricing` link.
   *  On by default; `VITE_BRAND_PRICING_NAV=off` hides it on a site that sells
   *  nothing (the route itself still renders). Build-time only. */
  pricingNav: boolean;
}

/** The stock signed-in landing path (ADR 0487). */
export const DEFAULT_APP_HOME_PATH = '/dashboard';

/**
 * `VITE_BRAND_APP_HOME_PATH` as a safe in-app path, else `/dashboard`.
 *
 * Accepted: one leading `/`, then path characters only. Refused, so the key can
 * never become an open redirect: `//host` (protocol-relative), any backslash
 * (browsers read `/\host` as `//host`), any whitespace or control character (the
 * URL parser strips tab and newline, so `/\t/host` becomes `//host`), and a
 * scheme (`https://…`, `javascript:…`), which cannot start with `/` anyway. A
 * query or fragment is refused too: the value names a route, nothing more.
 * Whether the route exists and is enabled is checked at navigation time
 * (`chrome/appHome.ts`), not here.
 */
export function appHomePath(raw: string | undefined): string {
  const v = raw?.trim();
  if (!v || v[0] !== '/' || v[1] === '/') return DEFAULT_APP_HOME_PATH;
  if (/[\\\s\u0000-\u001f\u007f?#]/.test(v)) return DEFAULT_APP_HOME_PATH;
  return v;
}

/**
 * RETIRED by ADR 1213 (no effect; kept so the key stays a known variable).
 * `VITE_BRAND_SITE_PUBLIC_MENU` as a boolean: on only for exactly `true` or `1`
 * (surrounding whitespace ignored). Anything else, unset included, is off, so a
 * stock build and every adopter that does not set it are unchanged.
 */
/**
 * ADR 1243 D7 — `VITE_BRAND_PRICING_NAV` as a boolean: off only for exactly `off`,
 * `false` or `0` (case and surrounding whitespace ignored). Anything else, unset
 * included, is on, so a stock build and every adopter that does not set it keep
 * the Pricing link.
 */
export function pricingNav(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return !(v === 'off' || v === 'false' || v === '0');
}

export function sitePublicMenu(raw: string | undefined): boolean {
  const v = raw?.trim();
  return v === 'true' || v === '1';
}

/**
 * The upstream openwop-app STOCK identity, exported as constants so a fork can be
 * TOLD apart from the stock build (`scripts/check-branding.sh`, `BrandLogo`,
 * `check-network-recorder-posture.mjs` compare against these — never against
 * `BRAND_DEFAULTS`, which a white-label fork rewrites).
 */
export const STOCK_OPENWOP_MARK_SRC = '/OpenWOP.svg';
export const STOCK_OPENWOP_IDENTITY = {
  productName: 'OpenWOP',
  assistantName: 'OpenWOP',
  homeUrl: 'https://openwop.dev/',
} as const;

/**
 * Is this the stock OpenWOP identity (the reference app), rather than a
 * white-label build? Product copy and artwork that describe OpenWOP itself —
 * the built-in front-page story, the protocol hero schematic — are shown only
 * when it is (#5226: a white-label domain served the OpenWOP home and hero art
 * until its operator published its own pages). Compares against the STOCK
 * identity, never `BRAND_DEFAULTS`, for the reason given above.
 */
export function isStockOpenwopBrand(b: Pick<BrandConfig, 'productName'>): boolean {
  return b.productName === STOCK_OPENWOP_IDENTITY.productName;
}

export const BRAND_DEFAULTS: BrandConfig = {
  productName: 'OpenWOP',
  brandMark: { pre: 'Open', emphasis: 'WOP', sub: 'agent platform' },
  tagline: 'agent platform',
  footerText: '',
  appFooterText: '',
  assistantName: 'OpenWOP',
  markSrc: '/OpenWOP.svg',
  markSrcDark: '',
  lockupSrc: '',
  lockupSrcDark: '',
  logoSrc: '/OpenWOP.svg',
  faviconSrc:
    "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>" +
    "<rect width='32' height='32' rx='6' fill='%23a35a30'/>" +
    "<text x='16' y='22' font-family='Bricolage Grotesque,Arial,sans-serif' " +
    "font-weight='700' font-size='20' fill='%23f4f1ea' text-anchor='middle'>O</text></svg>",
  documentTitle: 'OpenWOP — agent platform',
  description:
    'The reference app for OpenWOP, the open-source protocol for multi-agent workflow ' +
    'orchestration. Watch a workflow run, pause it for approval, rewind it.',
  fontsHref:
    'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..700' +
    '&family=Geist:wght@300;400;500;600;700&family=Geist+Mono:wght@400;500&display=swap',
  primaryDomain: 'app.openwop.dev',
  instanceName: 'OpenWOP',
  homeUrl: 'https://openwop.dev/',
  repoUrl: 'https://github.com/openwop/openwop',
  themeColor: '#1a1a17',
  defaultTheme: 'system',
  // Enterprise posture (ADR 0196 Phase 4): `none` is the PUBLIC-DEMO gate —
  // anonymous cookie tenancy so evaluators land straight in the app. A
  // white-label / enterprise install SHOULD ship `mode: 'sign-in'` in its
  // brand config so identity is mandatory from the first request (`password`
  // is a shared-secret stopgap, not an identity posture). See WHITE-LABEL.md.
  appGate: { mode: 'none', password: '' },
  appHomePath: DEFAULT_APP_HOME_PATH,
  sitePublicMenu: false,
  pricingNav: true,
};

/**
 * Curated font pairings for the Appearance editor (ADR 0170) — a known-good
 * display/body/mono triple + the Google Fonts `<link>` that loads them. Beats a
 * free-form URL field (which risks an unloaded family). Color/typography literals
 * live here because this module is the brand SSoT (allowlisted in
 * check-tsx-color-literals).
 */
export interface FontPairing { id: string; name: string; serif: string; sans: string; mono: string; fontsHref: string }
const GMONO = 'family=Geist+Mono:wght@400;500';
export const FONT_PAIRINGS: FontPairing[] = [
  {
    id: 'editorial', name: 'Editorial (default)',
    serif: '"Bricolage Grotesque", ui-sans-serif, system-ui, sans-serif',
    sans: '"Geist", ui-sans-serif, system-ui, sans-serif',
    mono: '"Geist Mono", ui-monospace, "SF Mono", Menlo, monospace',
    fontsHref: `https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..700&family=Geist:wght@300;400;500;600;700&${GMONO}&display=swap`,
  },
  {
    id: 'grotesk', name: 'Modern grotesk',
    serif: '"Fraunces", Georgia, serif',
    sans: '"Inter", ui-sans-serif, system-ui, sans-serif',
    mono: '"Geist Mono", ui-monospace, monospace',
    fontsHref: `https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,600&family=Inter:wght@400;500;600;700&${GMONO}&display=swap`,
  },
  {
    id: 'humanist', name: 'Warm humanist',
    serif: '"Newsreader", Georgia, serif',
    sans: '"Figtree", ui-sans-serif, system-ui, sans-serif',
    mono: '"Geist Mono", ui-monospace, monospace',
    fontsHref: `https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,600&family=Figtree:wght@400;500;600;700&${GMONO}&display=swap`,
  },
];

/** The clay-ramp derivations (mirrors `styles/global.css` :root) as inline CSS
 *  vars, so the Appearance editor's preview can SCOPE a candidate accent: spread
 *  `{ '--clay': accent, ...CLAY_RAMP_DERIVATIONS }` onto a preview container and the
 *  derived ramp recomputes from that accent (relative-color), recoloring only the
 *  preview, not the live `:root`. Kept here (the brand SSoT, allowlisted) so no
 *  `oklch(` literal lands in component code. */
export const CLAY_RAMP_DERIVATIONS: Record<string, string> = {
  '--clay-soft': 'oklch(from var(--clay) l c h / 0.10)',
  '--clay-text': 'oklch(from var(--clay) calc(l - 0.12) calc(c + 0.02) h)',
  '--clay-strong': 'oklch(from var(--clay) calc(l - 0.12) calc(c + 0.02) h)',
  '--clay-rule': 'oklch(from var(--clay) l c h / 0.35)',
  '--clay-wash': 'oklch(from var(--clay) l c h / 0.04)',
  '--clay-glow': 'oklch(from var(--clay) l c h / 0.50)',
  '--clay-bg-hi': 'oklch(from var(--clay) l c h / 0.06)',
};

/** Named SEED-SETS (ADR 0171) — starting points for the generative theme, NOT
 *  hardcoded ramps. Each carries an accent seed + a font pairing, and OPTIONALLY a
 *  neutral seed that tints the generated surfaces (omit → the stock AA-tuned grays).
 *  The editor feeds these into the theme generator (theme/generate.ts), so an
 *  operator begins from a designed identity, then customizes freely. `accent`/
 *  `neutralSeed` are oklch (token-safe). */
export interface BrandPreset { id: string; name: string; accent: string; neutralSeed?: string; fontPairing: string }
export const BRAND_PRESETS: BrandPreset[] = [
  { id: 'clay', name: 'Clay (default)', accent: 'oklch(58% 0.13 40)', fontPairing: 'editorial' },
  { id: 'slate', name: 'Cool slate', accent: 'oklch(58% 0.11 245)', neutralSeed: 'oklch(60% 0.012 245)', fontPairing: 'grotesk' },
  { id: 'forest', name: 'Forest', accent: 'oklch(56% 0.12 150)', neutralSeed: 'oklch(60% 0.012 150)', fontPairing: 'humanist' },
];

/**
 * The `VITE_BRAND_*` env-var name for each overridable field. Shared by
 * the client config and the Vite HTML plugin so the two never drift on
 * which variable feeds which field.
 */
export const BRAND_ENV_KEYS = {
  productName: 'VITE_BRAND_PRODUCT_NAME',
  markPre: 'VITE_BRAND_MARK_PRE',
  markEmphasis: 'VITE_BRAND_MARK_EMPHASIS',
  markSub: 'VITE_BRAND_MARK_SUB',
  tagline: 'VITE_BRAND_TAGLINE',
  footerText: 'VITE_BRAND_FOOTER_TEXT',
  appFooterText: 'VITE_BRAND_APP_FOOTER_TEXT',
  assistantName: 'VITE_BRAND_ASSISTANT_NAME',
  markSrc: 'VITE_BRAND_MARK_SRC',
  markSrcDark: 'VITE_BRAND_MARK_SRC_DARK',
  lockupSrc: 'VITE_BRAND_LOCKUP_SRC',
  lockupSrcDark: 'VITE_BRAND_LOCKUP_SRC_DARK',
  logoSrc: 'VITE_BRAND_LOGO_SRC',
  faviconSrc: 'VITE_BRAND_FAVICON_SRC',
  documentTitle: 'VITE_BRAND_DOCUMENT_TITLE',
  description: 'VITE_BRAND_DESCRIPTION',
  fontsHref: 'VITE_BRAND_FONTS_HREF',
  primaryDomain: 'VITE_BRAND_PRIMARY_DOMAIN',
  instanceName: 'VITE_BRAND_INSTANCE_NAME',
  homeUrl: 'VITE_BRAND_HOME_URL',
  repoUrl: 'VITE_BRAND_REPO_URL',
  themeColor: 'VITE_BRAND_THEME_COLOR',
  defaultTheme: 'VITE_BRAND_DEFAULT_THEME',
  appGateMode: 'VITE_BRAND_APP_GATE_MODE',
  appGatePassword: 'VITE_BRAND_APP_GATE_PASSWORD',
  /** Read by `privacyHref.ts`, not by the resolver below; listed so this map is
   *  the complete set of brand build variables (BRAND-01). */
  privacyUrl: 'VITE_BRAND_PRIVACY_URL',
  /** Read by `consentOptions.ts` (#6150, #6155); listed for BRAND-01 like the one above. */
  consentClearance: 'VITE_BRAND_CONSENT_CLEARANCE',
  consentFooter: 'VITE_BRAND_CONSENT_FOOTER',
  appHomePath: 'VITE_BRAND_APP_HOME_PATH',
  sitePublicMenu: 'VITE_BRAND_SITE_PUBLIC_MENU',
  pricingNav: 'VITE_BRAND_PRICING_NAV',
} as const;

/** Every `VITE_BRAND_*` build variable this app reads. The Vite config refuses any
 *  other `VITE_BRAND_*` name, and the compose pack forwards exactly this set
 *  (`deploy/compose`), so a typo or an unforwarded variable fails loudly instead
 *  of shipping the default identity (gap-closure plan S01-R3 / BRAND-01). */
export const KNOWN_BRAND_ENV_VARS: readonly string[] = Object.values(BRAND_ENV_KEYS);

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** `VITE_BRAND_*` names set in `env` that this app does not read, each with the
 *  closest known name when one is near (a likely typo). */
export function unknownBrandEnvVars(
  env: Record<string, string | undefined>,
): { name: string; didYouMean?: string }[] {
  return Object.keys(env)
    .filter((name) => name.startsWith('VITE_BRAND_') && !KNOWN_BRAND_ENV_VARS.includes(name))
    .sort()
    .map((name) => {
      let best: string | undefined;
      let bestD = Infinity;
      for (const known of KNOWN_BRAND_ENV_VARS) {
        const d = editDistance(name, known);
        if (d < bestD) { bestD = d; best = known; }
      }
      return best !== undefined && bestD <= 3 ? { name, didYouMean: best } : { name };
    });
}

/** A non-empty string, or the fallback when unset/blank. */
export function coalesce(value: string | undefined, fallback: string): string {
  return value != null && value.trim() !== '' ? value : fallback;
}

/** A non-empty string, or `undefined` when unset/blank. */
export function optional(value: string | undefined): string | undefined {
  return value != null && value.trim() !== '' ? value : undefined;
}

function coalesceTheme(
  value: string | undefined,
  fallback: BrandConfig['defaultTheme'],
): BrandConfig['defaultTheme'] {
  return value === 'system' || value === 'light' || value === 'dark' ? value : fallback;
}

function coalesceGateMode(
  value: string | undefined,
  fallback: BrandConfig['appGate']['mode'],
): BrandConfig['appGate']['mode'] {
  return value === 'none' || value === 'password' || value === 'sign-in' ? value : fallback;
}

/**
 * Resolve a full `BrandConfig` from a flat env bag (Node `process.env`
 * shape: `Record<string, string | undefined>`). Used by the Vite plugin.
 * The client uses `brand.ts`, which reads the statically-inlined
 * `import.meta.env` instead so Vite can tree-shake per build.
 */
export function resolveBrandFromEnv(
  env: Record<string, string | undefined>,
): BrandConfig {
  const k = BRAND_ENV_KEYS;
  const markSrc = optional(env[k.markSrc]) ?? optional(env[k.logoSrc]) ?? BRAND_DEFAULTS.markSrc;
  const markSrcDark = optional(env[k.markSrcDark]) ?? BRAND_DEFAULTS.markSrcDark;
  const lockupSrc = optional(env[k.lockupSrc]) ?? BRAND_DEFAULTS.lockupSrc;
  const lockupSrcDark = optional(env[k.lockupSrcDark]) ?? BRAND_DEFAULTS.lockupSrcDark;
  return {
    productName: coalesce(env[k.productName], BRAND_DEFAULTS.productName),
    brandMark: {
      pre: coalesce(env[k.markPre], BRAND_DEFAULTS.brandMark.pre),
      emphasis: coalesce(env[k.markEmphasis], BRAND_DEFAULTS.brandMark.emphasis),
      sub: coalesce(env[k.markSub], BRAND_DEFAULTS.brandMark.sub),
    },
    tagline: coalesce(env[k.tagline], BRAND_DEFAULTS.tagline),
    footerText: coalesce(env[k.footerText], BRAND_DEFAULTS.footerText),
    appFooterText: coalesce(env[k.appFooterText], BRAND_DEFAULTS.appFooterText),
    assistantName: coalesce(env[k.assistantName], BRAND_DEFAULTS.assistantName),
    markSrc,
    markSrcDark,
    lockupSrc,
    lockupSrcDark,
    logoSrc: markSrc,
    faviconSrc: coalesce(env[k.faviconSrc], BRAND_DEFAULTS.faviconSrc),
    documentTitle: coalesce(env[k.documentTitle], BRAND_DEFAULTS.documentTitle),
    description: coalesce(env[k.description], BRAND_DEFAULTS.description),
    fontsHref: coalesce(env[k.fontsHref], BRAND_DEFAULTS.fontsHref),
    primaryDomain: coalesce(env[k.primaryDomain], BRAND_DEFAULTS.primaryDomain),
    instanceName: coalesce(env[k.instanceName], BRAND_DEFAULTS.instanceName),
    homeUrl: coalesce(env[k.homeUrl], BRAND_DEFAULTS.homeUrl),
    repoUrl: coalesce(env[k.repoUrl], BRAND_DEFAULTS.repoUrl),
    themeColor: coalesce(env[k.themeColor], BRAND_DEFAULTS.themeColor),
    defaultTheme: coalesceTheme(env[k.defaultTheme], BRAND_DEFAULTS.defaultTheme),
    appGate: {
      mode: coalesceGateMode(env[k.appGateMode], BRAND_DEFAULTS.appGate.mode),
      password: coalesce(env[k.appGatePassword], BRAND_DEFAULTS.appGate.password),
    },
    appHomePath: appHomePath(env[k.appHomePath]),
    sitePublicMenu: sitePublicMenu(env[k.sitePublicMenu]),
    pricingNav: pricingNav(env[k.pricingNav]),
  };
}

/**
 * The `<link rel="preconnect">` hints index.html carries for its font stylesheet
 * (`{{BRAND_FONTS_PRECONNECT}}`). A preconnect opens a TLS connection whether or not
 * anything is fetched from it, so the Google hosts are hinted ONLY when `fontsHref`
 * is the Google Fonts stylesheet. A deployment that self-hosts its fonts
 * (a same-origin `VITE_BRAND_FONTS_HREF`) gets no hint and contacts no third party.
 */
export function fontPreconnectLinks(fontsHref: string): string {
  let host: string;
  try { host = new URL(fontsHref).host; } catch { return ''; }
  if (host !== 'fonts.googleapis.com') return '';
  return '<link rel="preconnect" href="https://fonts.googleapis.com" />\n'
    + '    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />';
}
