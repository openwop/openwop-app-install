/**
 * ADR 0517 (Codex correction 2026-11-10, rescued 2026-12-01) — a saved binding to a
 * provider this build does not know is NOT a missing key.
 *
 * Before: the hook either rendered it as ready (a provider the UI cannot draw) or, with
 * no server vouch, fell to `needs-key`, and the first-run wizard's save then replaced
 * the user's newer choice. Now it is `unsupported-config`: never healed (no PUT), never
 * cached, and still recognized on a later background refresh. An explicit setConfig
 * replaces it.
 *
 * Reds if: the step-0 guard is removed (ready / needs-key + a PUT), the remembered
 * binding is dropped (the second refresh falls to needs-key), or an explicit choice
 * cannot replace it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type * as ByokClient from '../byokClient.js';

const getActiveConfig = vi.fn<typeof ByokClient.getActiveConfig>();
const putActiveConfig = vi.fn<typeof ByokClient.putActiveConfig>();
const clearActiveConfig = vi.fn<typeof ByokClient.clearActiveConfig>();
const listStoredRefs = vi.fn<typeof ByokClient.listStoredRefs>();
vi.mock('../../../platform/useStorageSubject.js', () => ({ useStorageSubject: () => ({ status: 'user', subject: 'u1' }) }));
vi.mock('../byokClient.js', () => ({
  getActiveConfig: (...a: Parameters<typeof ByokClient.getActiveConfig>) => getActiveConfig(...a),
  putActiveConfig: (...a: Parameters<typeof ByokClient.putActiveConfig>) => putActiveConfig(...a),
  clearActiveConfig: (...a: Parameters<typeof ByokClient.clearActiveConfig>) => clearActiveConfig(...a),
  listStoredRefs: (...a: Parameters<typeof ByokClient.listStoredRefs>) => listStoredRefs(...a),
}));

const { useBYOKConfig } = await import('../useBYOKConfig.js');
const LS_KEY = 'openwop-app.byok.activeConfig';
// A provider id this build's catalog does not contain (a newer server / removed provider).
const FUTURE = { provider: 'future-ai', model: 'future-1', credentialRef: 'byok:future-ai' } as unknown as Parameters<typeof ByokClient.putActiveConfig>[0];
const GOOGLE = { provider: 'google', model: 'gemini-3.1-flash-lite', credentialRef: 'byok:google' } as Parameters<typeof ByokClient.putActiveConfig>[0];

beforeEach(() => {
  localStorage.clear();
  getActiveConfig.mockReset(); putActiveConfig.mockReset(); clearActiveConfig.mockReset(); listStoredRefs.mockReset();
  putActiveConfig.mockImplementation(async (cfg) => ({ config: cfg, valid: true, anonymous: false }));
  listStoredRefs.mockResolvedValue(['byok:future-ai', 'byok:google']);
});

describe('ADR 0517 — an unsupported saved binding is kept, not replaced', () => {
  it('a server binding this build does not know is unsupported-config, never ready, never re-saved or cached', async () => {
    getActiveConfig.mockResolvedValue({ config: FUTURE, valid: true, anonymous: false });
    const { result } = renderHook(() => useBYOKConfig());
    await waitFor(() => expect(result.current.status).toBe('unsupported-config'));
    expect(result.current.isValid).toBe(false);
    expect(result.current.config).toBeNull();
    expect(putActiveConfig).not.toHaveBeenCalled();
    expect(localStorage.getItem(LS_KEY)).toBeNull();
  });

  it('a cached browser binding this build does not know is not healed onto the server', async () => {
    localStorage.setItem(LS_KEY, JSON.stringify(FUTURE));
    getActiveConfig.mockResolvedValue({ config: null, valid: false, anonymous: false });
    const { result } = renderHook(() => useBYOKConfig());
    await waitFor(() => expect(result.current.status).toBe('unsupported-config'));
    expect(putActiveConfig).not.toHaveBeenCalled();
  });

  it('stays unsupported on a later background refresh with no server pointer (never falls to needs-key)', async () => {
    getActiveConfig.mockResolvedValueOnce({ config: FUTURE, valid: true, anonymous: false });
    const { result } = renderHook(() => useBYOKConfig());
    await waitFor(() => expect(result.current.status).toBe('unsupported-config'));
    getActiveConfig.mockResolvedValue({ config: null, valid: false, anonymous: false });
    await act(async () => { await result.current.refresh({ background: true }); });
    expect(result.current.status).toBe('unsupported-config');
    expect(putActiveConfig).not.toHaveBeenCalled();
  });

  it('an explicit choice replaces it', async () => {
    getActiveConfig.mockResolvedValueOnce({ config: FUTURE, valid: true, anonymous: false });
    const { result } = renderHook(() => useBYOKConfig());
    await waitFor(() => expect(result.current.status).toBe('unsupported-config'));
    getActiveConfig.mockResolvedValue({ config: GOOGLE, valid: true, anonymous: false });
    await act(async () => { await result.current.setConfig(GOOGLE); });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(putActiveConfig).toHaveBeenCalledWith(GOOGLE);
    expect(result.current.config).toEqual(GOOGLE);
  });
});
