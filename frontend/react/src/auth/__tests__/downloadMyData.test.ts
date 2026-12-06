/**
 * ADR 1170 — the "Download my data" client. Red when: a 429 is treated as a
 * failure instead of telling the person when to retry (1); the file is not saved
 * under the server's filename (2); a partial export (some store did not answer)
 * reads as complete (3); a server error saves anything (4).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { downloadMyData } from '../downloadMyData.js';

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
});
