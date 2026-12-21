/**
 * ADR 1170 — the "Download my data" client. Red when: a 429 is treated as a
 * failure instead of telling the person when to retry (1); the file is not saved
 * under the server's filename (2); a partial export (some store did not answer)
 * reads as complete (3); a server error saves anything (4); a stored export
 * (ADR 1170 P3) is not opened through its own signed URL, or a link path the
 * client did not expect is followed (5); the consent console's admin export
 * (ADR 1170 P3b) does not open its own door's signed URL, or follows another
 * door's link (6).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { downloadMyData } from '../downloadMyData.js';
import { config } from '../../client/config.js';
import { exportSubjectData } from '../../features/consent/consentClient.js';

function respond(status: number, body: string, headers: Record<string, string> = {}): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(status === 204 ? null : body, { status, headers })));
}

// jsdom has no object URLs; give the spies something to wrap.
beforeAll(() => {
  if (typeof URL.createObjectURL !== 'function') Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:stub', configurable: true, writable: true });
  if (typeof URL.revokeObjectURL !== 'function') Object.defineProperty(URL, 'revokeObjectURL', { value: () => {}, configurable: true, writable: true });
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('ADR 1170 — downloadMyData', () => {
  it('1. a 429 reports the wait from Retry-After', async () => {
    respond(429, '{}', { 'retry-after': '42' });
    expect(await downloadMyData()).toEqual({ ok: false, reason: 'throttled', retryAfterS: 42 });
  });

  it('2. a complete export is saved under the server\'s filename', async () => {
    respond(200, JSON.stringify({ ok: true, workspaces: [] }), { 'content-disposition': 'attachment; filename="openwop-data-export-2026-11-27.json"' });
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let saved = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved = this.download; });
    expect(await downloadMyData()).toEqual({ ok: true, complete: true });
    expect(created).toHaveBeenCalledOnce();
    expect(saved).toBe('openwop-data-export-2026-11-27.json');
  });

  it('3. a partial export still saves, and says it is partial', async () => {
    respond(200, JSON.stringify({ ok: false, failed: 1, workspaces: [] }));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    expect(await downloadMyData()).toEqual({ ok: true, complete: false });
  });

  it('4. a server error saves nothing', async () => {
    respond(500, 'boom');
    const created = vi.spyOn(URL, 'createObjectURL');
    expect(await downloadMyData()).toEqual({ ok: false, reason: 'failed', status: 500 });
    expect(created).not.toHaveBeenCalled();
  });

  it('5. ADR 1170 P3: a stored export opens its signed URL, and a foreign link path is refused', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      calls.push(String(u));
      if (String(u).includes('?link=')) return new Response(JSON.stringify({ url: 'https://storage.example/obj.zip?sig=1', expiresAt: '2026-12-19T00:01:00Z' }), { status: 200 });
      return new Response(JSON.stringify({ version: 1, delivery: 'link', ok: false, failed: 1, linkId: 'x', download: '/host/openwop-app/account/data-export?link=1797000000000.abc' }), { status: 200 });
    }));
    const created = vi.spyOn(URL, 'createObjectURL');
    let opened = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { opened = this.href; });
    expect(await downloadMyData()).toEqual({ ok: true, complete: false });
    expect(calls[1]).toMatch(/\/host\/openwop-app\/account\/data-export\?link=1797000000000\.abc$/);
    expect(opened).toBe('https://storage.example/obj.zip?sig=1');
    expect(created).not.toHaveBeenCalled();
    // A relative signed URL (the memory backend's API path) gets the API base.
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u).includes('?link=')
      ? new Response(JSON.stringify({ url: '/host/openwop-app/blob/presigned/tok' }), { status: 200 })
      : new Response(JSON.stringify({ delivery: 'link', ok: true, download: '/host/openwop-app/account/data-export?link=1797000000000.abc' }), { status: 200 }))));
    expect(await downloadMyData()).toEqual({ ok: true, complete: true });
    expect(new URL(opened).pathname).toBe(new URL(`${config.baseUrl}/host/openwop-app/blob/presigned/tok`, 'http://localhost').pathname);
    // A link body pointing anywhere else is not followed.
    respond(200, JSON.stringify({ delivery: 'link', ok: true, download: 'https://evil.example/x' }));
    expect(await downloadMyData()).toEqual({ ok: false, reason: 'failed', status: 0 });
  });

  it('6. ADR 1170 P3b: the admin export opens its own door\'s signed URL, and refuses another door\'s link', async () => {
    const own = '/host/openwop-app/consent/orgs/org-1/subjects/alice%40example.com/export?link=1797000000000.abc';
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      calls.push(String(u));
      if (String(u).includes('?link=')) return new Response(JSON.stringify({ url: 'https://storage.example/admin.zip?sig=1' }), { status: 200 });
      return new Response(JSON.stringify({ delivery: 'link', ok: true, rowCount: 4, failed: 0, linkId: 'x', download: own }), { status: 200 });
    }));
    const created = vi.spyOn(URL, 'createObjectURL');
    let opened = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { opened = this.href; });
    expect(await exportSubjectData('org-1', 'alice@example.com')).toEqual({ complete: true, rowCount: 4, failed: 0 });
    expect(calls[1]).toBe(`${config.baseUrl}${own}`);
    expect(opened).toBe('https://storage.example/admin.zip?sig=1');
    expect(created).not.toHaveBeenCalled();
    // The self-serve door's link (or any other path) is not this door's: refused, nothing opened.
    opened = '';
    respond(200, JSON.stringify({ delivery: 'link', ok: true, download: '/host/openwop-app/account/data-export?link=1797000000000.abc' }));
    await expect(exportSubjectData('org-1', 'alice@example.com')).rejects.toThrow(/unexpected download link/);
    expect(opened).toBe('');
  });
});
