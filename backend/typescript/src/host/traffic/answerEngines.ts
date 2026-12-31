/**
 * Campaign Studio ANL-15 — which AI answer engine sent a visit.
 *
 * A MAINTAINED list, not a heuristic: an engine is recognised only by a host or a
 * campaign-source value named here, so an unknown referrer is never guessed into
 * this channel. Hosts match exactly or as a parent domain (`www.perplexity.ai`
 * matches `perplexity.ai`); they never match as a substring (`notchatgpt.com`
 * does not match). Add an engine by adding a row; the summary and the page pick
 * it up from `ANSWER_ENGINES`.
 */
export interface AnswerEngine {
  id: string;
  name: string;
  /** Referrer hosts (and their subdomains) that mean this engine. */
  hosts: readonly string[];
  /** `utm_source` values the engine itself stamps on outbound links. */
  utmSources: readonly string[];
}

export const ANSWER_ENGINES: readonly AnswerEngine[] = [
  { id: 'chatgpt', name: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com'], utmSources: ['chatgpt.com', 'chatgpt'] },
  { id: 'perplexity', name: 'Perplexity', hosts: ['perplexity.ai'], utmSources: ['perplexity', 'perplexity.ai'] },
  { id: 'claude', name: 'Claude', hosts: ['claude.ai'], utmSources: ['claude.ai'] },
  { id: 'gemini', name: 'Gemini', hosts: ['gemini.google.com'], utmSources: ['gemini'] },
  { id: 'copilot', name: 'Microsoft Copilot', hosts: ['copilot.microsoft.com', 'copilot.cloud.microsoft', 'm365.cloud.microsoft'], utmSources: ['copilot'] },
  { id: 'meta-ai', name: 'Meta AI', hosts: ['meta.ai'], utmSources: [] },
  { id: 'grok', name: 'Grok', hosts: ['grok.com'], utmSources: [] },
  { id: 'deepseek', name: 'DeepSeek', hosts: ['chat.deepseek.com'], utmSources: [] },
  { id: 'mistral', name: 'Le Chat', hosts: ['chat.mistral.ai'], utmSources: [] },
  { id: 'you', name: 'You.com', hosts: ['you.com'], utmSources: [] },
  { id: 'phind', name: 'Phind', hosts: ['phind.com'], utmSources: [] },
];

function hostOf(referrer: string | undefined): string | null {
  if (!referrer) return null;
  try {
    const u = new URL(referrer.includes('://') ? referrer : `https://${referrer}`);
    return u.hostname.toLowerCase().replace(/\.$/, '') || null;
  } catch { return null; }
}

/** The engine a visit came from, or `null`. The referrer wins over the campaign
 *  source: it is the browser's own statement, while a `utm_source` is whatever
 *  the link said. */
export function answerEngineOf(visit: { referrer?: string | undefined; utmSource?: string | undefined }): AnswerEngine | null {
  const host = hostOf(visit.referrer);
  if (host) {
    const byHost = ANSWER_ENGINES.find((e) => e.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
    if (byHost) return byHost;
  }
  const source = visit.utmSource?.trim().toLowerCase();
  if (source) return ANSWER_ENGINES.find((e) => e.utmSources.includes(source)) ?? null;
  return null;
}
