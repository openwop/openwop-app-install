/**
 * ANL-05 — building a tagged link, and the client calls behind the screen.
 *
 *  - labels are added and NOTHING else on the address changes: the existing query is
 *    kept byte for byte, and the labels go before the #fragment;
 *  - a label already on the address wins, and is reported, never overwritten;
 *  - a refusal carries the server's status, reason and field;
 *  - a checker report that does not answer for every link is a failed read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_TAGS, buildTaggedLink, destinationProblem, lacksAddress, parseValues } from '../tagged-links/taggedLink.js';
import { CampaignIntelError, deleteUtmAlias, lintUtmLinks, saveUtmPolicy } from '../campaignIntelClient.js';

const tags = { ...NO_TAGS, source: 'newsletter', medium: 'email', campaign: 'spring sale' };

describe('buildTaggedLink', () => {
  it('keeps the query byte for byte and puts the labels before the fragment', () => {
    expect(buildTaggedLink('https://ex.com/p?flag&q=a%20b&path=/x#buy', tags)).toEqual({
      url: 'https://ex.com/p?flag&q=a%20b&path=/x&utm_source=newsletter&utm_medium=email&utm_campaign=spring+sale#buy',
      kept: [],
    });
  });

  it('joins correctly with no query, a bare "?" and a trailing "&"', () => {
    const one = { ...NO_TAGS, source: 'a' };
    expect(buildTaggedLink('https://ex.com', one).url).toBe('https://ex.com?utm_source=a');
    expect(buildTaggedLink('https://ex.com/?', one).url).toBe('https://ex.com/?utm_source=a');
    expect(buildTaggedLink('https://ex.com/?x=1&', one).url).toBe('https://ex.com/?x=1&utm_source=a');
    // A "?" inside the fragment is not a query.
    expect(buildTaggedLink('https://ex.com/#/r?x=1', one).url).toBe('https://ex.com/?utm_source=a#/r?x=1');
  });

  it('escapes a value that would otherwise break out of its label', () => {
    expect(buildTaggedLink('https://ex.com/', { ...NO_TAGS, source: 'a&b=c#d' }).url).toBe('https://ex.com/?utm_source=a%26b%3Dc%23d');
  });

  it('a label already on the address wins and is reported only when it differs', () => {
    const r = buildTaggedLink('https://ex.com/?utm_source=partner&utm_medium=email', tags);
    expect(r.url).toBe('https://ex.com/?utm_source=partner&utm_medium=email&utm_campaign=spring+sale');
    expect(r.kept).toEqual([{ field: 'source', value: 'partner' }]);
  });

  it('with no labels the address is untouched', () => {
    expect(buildTaggedLink('https://ex.com/a?b=1#c', NO_TAGS).url).toBe('https://ex.com/a?b=1#c');
  });
});

describe('destinations and pasted values', () => {
  it('names what is wrong with a destination', () => {
    expect(destinationProblem('  ')).toBe('empty');
    expect(destinationProblem('ex.com/page')).toBe('scheme');
    expect(destinationProblem('javascript:alert(1)')).toBe('scheme');
    expect(destinationProblem('https://')).toBe('invalid');
    expect(destinationProblem('https://ex.com/a b')).toBe('invalid');
    expect(destinationProblem('HTTPS://ex.com')).toBeNull();
  });
  it('spots a link with no address in front', () => {
    expect(lacksAddress('ex.com/page')).toBe(true);
    expect(lacksAddress('/page')).toBe(false);
    expect(lacksAddress('https://ex.com')).toBe(false);
  });
  it('splits values on commas and lines, dropping blanks and repeats', () => {
    expect(parseValues(' email, cpc\n\nemail ,, paid social ')).toEqual(['email', 'cpc', 'paid social']);
  });
});

describe('client', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const answer = (status: number, body: unknown) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', f);
    return f;
  };

  it('a refusal carries status, reason and field', async () => {
    answer(409, { error: 'conflict', message: 'changed', details: { reason: 'utm_policy_stale', field: 'version' } });
    const e = await saveUtmPolicy('o1', { sources: [], mediums: [], required: [], case: 'any' }, 3).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(CampaignIntelError);
    expect(e).toMatchObject({ status: 409, reason: 'utm_policy_stale', field: 'version', message: 'changed' });
  });

  it('a save sends every rule and the version that was read', async () => {
    const f = answer(200, { policy: {}, version: 4, isDefault: false });
    await saveUtmPolicy('o 1', { sources: [], mediums: ['email'], required: ['utm_source'], case: 'lower' }, 3);
    expect(String(f.mock.calls[0]?.[0])).toContain('/campaign-intel/orgs/o%201/utm-policy');
    expect(JSON.parse(String(f.mock.calls[0]?.[1]?.body))).toEqual({ sources: [], mediums: ['email'], required: ['utm_source'], case: 'lower', expectedVersion: 3 });
  });

  it('an incomplete checker report is a failure, not "no problems"', async () => {
    answer(200, { policyVersion: 0, results: [] });
    await expect(lintUtmLinks('o1', ['https://ex.com'])).rejects.toThrow(/incomplete/);
  });

  it('an alias name is escaped in the path', async () => {
    const f = answer(200, { deleted: true });
    await deleteUtmAlias('o1', 'a/b?c');
    expect(String(f.mock.calls[0]?.[0])).toMatch(/\/utm-aliases\/a%2Fb%3Fc$/);
  });
});
