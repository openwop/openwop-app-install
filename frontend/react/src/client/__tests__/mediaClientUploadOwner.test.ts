/**
 * ADR 1211 D5.2 (P1) — a chat attachment large enough to upload carries the
 * conversation's org and project, so its bytes are read by the conversation's
 * people and not by the whole workspace. Small files go inline (no upload) and
 * a conversation with neither sends neither.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INLINE_THRESHOLD_BYTES, fileToContentPart, uploadOwnerOf } from '../mediaClient.js';

const bigPng = (): File => new File([new Uint8Array(INLINE_THRESHOLD_BYTES + 10)], 'big.png', { type: 'image/png' });

function captureUpload(): { bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ url: '/host/openwop-app/assets/tok' }), { status: 201, headers: { 'content-type': 'application/json' } });
  }));
  return { bodies };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('ADR 1211 — uploadOwnerOf', () => {
  it('a project conversation sends its project only; a client conversation its org; others nothing', () => {
    expect(uploadOwnerOf({ ownerSubject: { kind: 'project', id: 'p1' }, client: { orgId: 'org-a' } })).toEqual({ ownerSubject: { kind: 'project', id: 'p1' } });
    expect(uploadOwnerOf({ client: { orgId: 'org-a' } })).toEqual({ orgId: 'org-a' });
    expect(uploadOwnerOf({ ownerSubject: { kind: 'agent', id: 'iris' } })).toBeUndefined();
    expect(uploadOwnerOf(undefined)).toBeUndefined();
  });
});

describe('ADR 1211 — fileToContentPart sends the owner with an upload', () => {
  it('sends orgId and ownerSubject when the conversation carries them', async () => {
    const { bodies } = captureUpload();
    await fileToContentPart(bigPng(), { orgId: 'org-a', ownerSubject: { kind: 'project', id: 'p1' } });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ orgId: 'org-a', ownerSubject: { kind: 'project', id: 'p1' }, name: 'big.png' });
  });

  it('sends neither when there is no owner', async () => {
    const { bodies } = captureUpload();
    await fileToContentPart(bigPng());
    expect(bodies[0]).not.toHaveProperty('orgId');
    expect(bodies[0]).not.toHaveProperty('ownerSubject');
  });
});
