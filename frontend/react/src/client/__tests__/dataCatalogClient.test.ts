/**
 * grade-code UI-5 — the data catalog client reads the canonical error envelope
 * (`{ error: '<code>', message }`), where `error` is a STRING code, through the
 * shared reader. It used to read `error.message`, which is undefined on that
 * shape, so every refusal surfaced as a bare status line.
 *
 * Red when: the message of a canonical envelope is lost (1); a code-only body
 * does not fall back to its code (2); a non-JSON body loses the status line (3).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDataCatalog, DataCatalogRequestError } from '../dataCatalogClient.js';

const respond = (status: number, body: string): void => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, statusText: 'Forbidden', headers: { 'content-type': 'application/json' } })));
};
afterEach(() => { vi.unstubAllGlobals(); });

describe('getDataCatalog errors', () => {
  it('1. a canonical envelope surfaces its message', async () => {
    respond(403, JSON.stringify({ error: 'forbidden', message: 'Only a superadmin can read the data catalog.' }));
    const err = await getDataCatalog().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DataCatalogRequestError);
    expect((err as DataCatalogRequestError).status).toBe(403);
    expect((err as Error).message).toBe('Only a superadmin can read the data catalog.');
  });

  it('2. a code-only envelope surfaces the code', async () => {
    respond(403, JSON.stringify({ error: 'forbidden' }));
    expect(((await getDataCatalog().catch((e: unknown) => e)) as Error).message).toBe('forbidden');
  });

  it('3. a body that is not JSON keeps the status line', async () => {
    respond(500, 'oops');
    expect(((await getDataCatalog().catch((e: unknown) => e)) as Error).message).toBe('500 Forbidden');
  });
});
