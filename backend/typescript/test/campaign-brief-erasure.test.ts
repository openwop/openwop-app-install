/**
 * Data A+ assessment — the campaign-brief eraser re-attributes the author: the
 * persona stays, the erased member's id is replaced with the erased-user marker,
 * and another member's persona is untouched.
 *
 * Red when: an erased member's id survives as a persona's `createdBy`, the row is
 * deleted, or another member's id is touched (1).
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPersona, listPersonas } from '../src/features/campaign-brief/personaService.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('campaign-brief erasure', () => {
  it('1. the author is re-attributed; the row and other authors stay', async () => {
    const T = `t-cb-${Date.now().toString(36)}`;
    await createPersona(T, T, 'user:erase-me', { name: 'Busy founders' });
    await createPersona(T, T, 'user:keep-me', { name: 'Ops managers' });
    await eraseSubject(T, 'user:erase-me');
    const creators = (await listPersonas(T, T)).map((p) => p.createdBy).sort();
    expect(creators).toEqual([ERASED_USER_REF, 'user:keep-me'].sort());
  });
});
