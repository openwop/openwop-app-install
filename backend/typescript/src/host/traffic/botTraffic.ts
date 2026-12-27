/**
 * ADR 0951 D2 — is this behavior-capture batch from a bot, crawler, AI agent or
 * automation? Such traffic is excluded from heat aggregates (and later replay) and
 * counted separately.
 *
 * Deliberately NOT `publishing/prerenderService.isBotUserAgent`: that is an
 * allowlist of crawlers that should receive the SEO prerender (a positive list of
 * named unfurlers). Excluding traffic from measurement wants the opposite
 * posture — anything that looks automated is out, including headless browsers
 * and HTTP libraries that would never ask for a prerender. A missing user agent
 * counts as automated: every real browser sends one.
 */
const AUTOMATION_TOKENS = [
  'bot', 'crawl', 'spider', 'slurp', 'headless', 'puppeteer', 'playwright', 'phantomjs', 'selenium', 'webdriver',
  'lighthouse', 'pagespeed', 'chrome-lighthouse', 'gtmetrix', 'pingdom', 'uptime',
  'curl/', 'wget/', 'python-requests', 'python-urllib', 'aiohttp', 'httpx', 'go-http-client', 'java/', 'okhttp',
  'node-fetch', 'undici', 'axios/', 'libwww-perl',
  // AI agents and fetchers that do not say "bot"
  'chatgpt-user', 'claude-user', 'claude-web', 'anthropic-ai', 'perplexity-user', 'cohere-ai', 'facebookexternalhit',
  'meta-externalagent', 'google-extended', 'ccbot', 'diffbot',
];

export function isAutomatedTraffic(userAgent: string | undefined, clientSaysAutomation: boolean): boolean {
  if (clientSaysAutomation) return true; // the page's own `navigator.webdriver` report
  if (!userAgent || !userAgent.trim()) return true;
  const ua = userAgent.toLowerCase();
  return AUTOMATION_TOKENS.some((t) => ua.includes(t));
}

/**
 * ADR 1276 D1 (Campaign Studio ANL-03) — the device class of a recorded visit, read
 * from the user agent AT INGEST; only the class is stored, never the agent string.
 * The same three classes the heat map uses (`heatStore.ts` `DEVICE_CLASSES`). An iPad
 * that reports a desktop Safari agent reads as desktop: the server cannot tell, and a
 * guess would be worse than the agent's own word.
 */
export function deviceClassOf(userAgent: string | undefined): 'mobile' | 'tablet' | 'desktop' | undefined {
  if (!userAgent || !userAgent.trim()) return undefined;
  const ua = userAgent.toLowerCase();
  if (/ipad|tablet|kindle|silk\/|playbook|(android(?!.*mobile))/.test(ua)) return 'tablet';
  if (/mobi|iphone|ipod|android|windows phone|blackberry|opera mini/.test(ua)) return 'mobile';
  return 'desktop';
}
