/**
 * ADR1149 new-start effect boundaries. Actual auth/header preparation retires
 * a callback during each host session request; a held fake microphone proves
 * Gemini checks again before constructing its vendor socket. Closed transport,
 * synthetic expired token and structural browser API substitutes only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerIdTokenRefresher, setCurrentIdToken } from '../../../client/config.js';
import { connectOpenAiRealtime, openRealtimeSession, openVoiceSession, type RealtimeSessionConfig } from '../voiceClient.js';
import { startGeminiRealtime } from '../realtimeClient.js';

const requests = [
  { name: 'walkie session', open: (check: () => void) => openVoiceSession({ conversationId: 'owned' }, check),
    response: { session: { sessionId: 'closed-walkie', status: 'open', streamRef: 'closed', turns: 0 }, transport: { kind: 'http-chunked', appendPath: '/closed/audio', commitPath: '/closed/commit' } } },
  { name: 'Gemini session mint', open: (check: () => void) => openRealtimeSession({ conversationId: 'owned' }, check),
    response: { realtime: null } },
  { name: 'OpenAI connect', open: (check: () => void) => connectOpenAiRealtime({ conversationId: 'owned', sdp: 'v=0' }, check),
    response: { sessionId: 'closed-openai', sdp: 'v=0' } },
];
afterEach(() => { registerIdTokenRefresher(null); setCurrentIdToken(null); vi.unstubAllGlobals(); });

describe('new voice session admission at the actual effect boundary', () => {
  it.each(requests)('refuses $name when real synchronous header refresh retires its admitted caller', async ({ open, response }) => {
    const fence = new Error('closed start retired'); let current = true;
    const check = () => { if (!current) throw fence; };
    const refresh = vi.fn(() => { current = false; });
    const fetch = vi.fn(async () => new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    // This is a synthetic JWT with a genuine parsed expired exp, not a credential.
    setCurrentIdToken('e30.' + btoa(JSON.stringify({ exp: 1 })) + '.closed');
    registerIdTokenRefresher(refresh);
    await expect(open(check)).rejects.toBe(fence);
    expect(refresh).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled();
    // The same actual request path must reach the closed transport when current.
    registerIdTokenRefresher(null); setCurrentIdToken(null); current = true;
    await open(check); expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('releases the actual prepared Gemini microphone if its owner retires while permission is pending', async () => {
    const stop = vi.fn(), connect = vi.fn(), permissionEntered = vi.fn();
    const mic = { getTracks: () => [{ stop }] };
    let release!: (value: typeof mic) => void;
    const held = new Promise<typeof mic>((done) => { release = done; });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => { permissionEntered(); return held; } } });
    vi.stubGlobal('WebSocket', class { constructor() { connect(); } });
    let current = true; const fence = new Error('closed Gemini start retired');
    const check = () => { if (!current) throw fence; };
    const session: RealtimeSessionConfig = { provider: 'gemini-live', model: 'closed-model', token: 'closed-test-token',
      connect: { kind: 'websocket', url: 'wss://closed.test/never-connect' }, instructions: '', tools: [] };
    const pending = startGeminiRealtime(session, { sessionId: 'closed-session', conversationId: 'owned' }, {}, check);
    expect(permissionEntered).toHaveBeenCalledTimes(1);
    current = false; release(mic);
    await expect(pending).rejects.toBe(fence);
    expect(stop).toHaveBeenCalledTimes(1); expect(connect).not.toHaveBeenCalled();
  });
});
