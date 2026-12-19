/**
 * ADR 1238 D6 — the lease owner id is distinct per Cloud Run instance.
 * `hostname()-pid` is `localhost-1` on every Cloud Run instance, so two
 * instances shared one owner token. Red when the K_REVISION branch is dropped,
 * loses its per-instance random part, or the local form changes.
 */
import { describe, expect, it } from 'vitest';
import { deriveInstanceId } from '../src/host/instanceId.js';

describe('deriveInstanceId', () => {
  it('on Cloud Run: revision plus a per-instance random value', () => {
    let n = 0;
    const rand = () => `r${++n}`;
    const env = { K_REVISION: 'openwop-app-backend-00901-abc' };
    const a = deriveInstanceId(env, 'localhost', 1, rand);
    const b = deriveInstanceId(env, 'localhost', 1, rand);
    expect(a).toBe('openwop-app-backend-00901-abc-r1');
    expect(a).not.toBe(b);
  });

  it('the default random part differs between two instances of one revision', () => {
    const env = { K_REVISION: 'rev-1' };
    expect(deriveInstanceId(env, 'localhost', 1)).not.toBe(deriveInstanceId(env, 'localhost', 1));
  });

  it('locally: hostname-pid, unchanged', () => {
    expect(deriveInstanceId({}, 'mac.local', 4242)).toBe('mac.local-4242');
    expect(deriveInstanceId({ K_REVISION: '  ' }, 'mac.local', 4242)).toBe('mac.local-4242');
  });
});
