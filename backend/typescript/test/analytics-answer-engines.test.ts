/**
 * unique-kill: backend/typescript/src/features/analytics/answerEngines.ts — an answer-engine visit matched by host substring, counted per event, or counted from another organisation
 *
 * Campaign Studio ANL-15 — visits from AI answer engines are their own channel.
 *
 * Sabotages (each run, each red): hosts matched as a substring reds 1; every event
 * of a visit counted (not only its pageview) reds 2; the campaign source winning
 * over the referrer reds 1; another org's visits counted reds 2.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { ANSWER_ENGINES, answerEngineOf } from '../src/features/analytics/answerEngines.js';
import { recordEvent, summarize } from '../src/features/analytics/analyticsService.js';

describe('ANL-15 — answer engines', () => {
  beforeEach(() => {
    __resetHostExtPersistence();
    initHostExtPersistence(openSqliteStorage(':memory:'));
  });

  it('1. an engine is recognised by its host or its own campaign source, and never guessed', () => {
    const id = (referrer?: string, utmSource?: string): string | null => answerEngineOf({ referrer, utmSource })?.id ?? null;
    expect(id('https://chatgpt.com/')).toBe('chatgpt');
    expect(id('https://chat.openai.com/c/abc')).toBe('chatgpt');
    expect(id('https://www.perplexity.ai/search')).toBe('perplexity');
    expect(id('https://CLAUDE.ai')).toBe('claude');
    expect(id('gemini.google.com/app')).toBe('gemini');
    expect(id(undefined, 'ChatGPT.com')).toBe('chatgpt');
    // Not a substring match, and not a parent-domain match the wrong way round.
    expect(id('https://notchatgpt.com/')).toBeNull();
    expect(id('https://chatgpt.com.evil.example/')).toBeNull();
    expect(id('https://google.com/search')).toBeNull(); // a search engine is not an answer engine
    expect(id('https://mail.google.com/')).toBeNull();
    expect(id(undefined, 'newsletter')).toBeNull();
    expect(id('not a url at all')).toBeNull();
    expect(id()).toBeNull();
    // The browser's referrer wins over what the link claimed.
    expect(id('https://www.perplexity.ai/', 'chatgpt.com')).toBe('perplexity');
    // An unknown referrer does not block a source the engine itself stamps.
    expect(id('https://example.com/', 'chatgpt.com')).toBe('chatgpt');
    // The list is well formed: unique ids, lower-case hosts and sources.
    expect(new Set(ANSWER_ENGINES.map((e) => e.id)).size).toBe(ANSWER_ENGINES.length);
    for (const e of ANSWER_ENGINES) for (const v of [...e.hosts, ...e.utmSources]) expect(v).toBe(v.toLowerCase());
  });

  it('2. the summary counts arrivals per engine: pageviews only, this org only, most first', async () => {
    const tenantId = `org:anl15-${Math.random().toString(36).slice(2)}`;
    const view = (orgId: string, raw: Record<string, unknown>): Promise<unknown> => recordEvent({ tenantId, orgId, raw: { type: 'pageview', path: '/p', ...raw } });
    await view('o1', { referrer: 'https://chatgpt.com/?q=secret' });
    await view('o1', { referrer: 'https://chatgpt.com/' });
    await view('o1', { referrer: 'https://www.perplexity.ai/search/x' });
    await view('o1', { utm: { source: 'chatgpt.com' } });
    await view('o1', { referrer: 'https://www.google.com/' });
    await view('o1', {});
    // The same visit's later event and conversion are not second arrivals.
    await recordEvent({ tenantId, orgId: 'o1', raw: { type: 'event', name: 'cta.clicked', referrer: 'https://chatgpt.com/' } });
    await recordEvent({ tenantId, orgId: 'o1', raw: { type: 'conversion', name: 'signup', referrer: 'https://chatgpt.com/' } });
    // Another org of the same tenant.
    await view('o2', { referrer: 'https://claude.ai/' });

    const s1 = await summarize(tenantId, 'o1');
    expect(s1.answerEngines).toEqual([
      { engine: 'chatgpt', name: 'ChatGPT', count: 3 },
      { engine: 'perplexity', name: 'Perplexity', count: 1 },
    ]);
    expect(s1.byType.pageview).toBe(6);
    expect((await summarize(tenantId, 'o2')).answerEngines).toEqual([{ engine: 'claude', name: 'Claude', count: 1 }]);
    expect((await summarize(tenantId, 'o-none')).answerEngines).toEqual([]);
  });
});
