/**
 * ADR 1039 D2 — the briefs client keeps the host error envelope's CODE
 * (`{ error: <code>, message }`) on the thrown error, which is how the page tells
 * "no Replicate key" (a designed state) from any other failure.
 *
 * Red when the client reads the code from the wrong field (the first cut read
 * `body.code`, which the envelope does not have) or drops it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadPdf, generateReel } from '../creativeBriefsClient.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('creativeBriefsClient — error code from the host envelope', () => {
  it('a 422 credential_required rejects with that code and the server message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'credential_required', message: 'Reels need a Replicate key.' }),
      { status: 422, headers: { 'content-type': 'application/json' } },
    )));
    await expect(generateReel('org-1', 'cb-1', { aspectRatio: '9:16' })).rejects.toMatchObject({ code: 'credential_required', message: 'Reels need a Replicate key.' });
  });

  it('a non-JSON failure still rejects, with no code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('bad gateway', { status: 502 })));
    const err = await generateReel('org-1', 'cb-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: unknown }).code).toBeUndefined();
  });
});

// Campaign Studio PRO-05 — the reader travels in the request and names the file.
// Red when the body drops the reader, the default is not the team's copy, or an
// outside copy downloads under the team copy's file name.
describe('creativeBriefsClient — downloadPdf asks for a reader', () => {
  async function run(audience?: 'internal' | 'contractor' | 'agency'): Promise<{ body: unknown; file: string }> {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(new Blob(['%PDF-']), { status: 200, headers: { 'content-type': 'application/pdf' } }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
    let file = '';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { file = this.download; });
    try {
      if (audience) await downloadPdf('org-1', 'cb-1', 'Spring hero: v2', audience); else await downloadPdf('org-1', 'cb-1', 'Spring hero: v2');
    } finally { click.mockRestore(); }
    const init = fetchMock.mock.calls[0]![1];
    return { body: JSON.parse(String(init?.body)), file };
  }

  it('the team’s copy by default; an outside reader is sent and is in the file name', async () => {
    expect(await run()).toEqual({ body: { audience: 'internal' }, file: 'Spring_hero_v2.pdf' });
    expect(await run('contractor')).toEqual({ body: { audience: 'contractor' }, file: 'Spring_hero_v2_contractor.pdf' });
    expect(await run('agency')).toEqual({ body: { audience: 'agency' }, file: 'Spring_hero_v2_agency.pdf' });
  });
});

