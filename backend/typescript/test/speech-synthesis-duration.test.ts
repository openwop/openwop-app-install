/**
 * `callSpeechSynthesizer` returns the measured audio length as `audio.durationSeconds`
 * (carried from Codex's DeckTalk work, f0c044ab9c: the film pipeline times captions and
 * cuts from it). Drives the REAL adapter with a stubbed OpenAI TTS response.
 *
 * Reds if: the adapter stops measuring the dispatched bytes, measures the wrong buffer,
 * or reports a duration it could not measure (opaque bytes must leave the field absent,
 * never 0 or NaN).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { createAiProvidersAdapter } from '../src/aiProviders/aiProvidersHost.js';
import type { HostAdapterSuite } from '../src/host/index.js';

/** A CBR MPEG-1 Layer III stream: 128 kbps, 44.1 kHz, `frames` frames of 1152 samples. */
function syntheticMp3(frames: number): Buffer {
  const frame = Buffer.alloc(Math.floor((1152 / 8) * 128_000 / 44_100));
  frame[0] = 0xff; frame[1] = 0xfb; frame[2] = 0x90;
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

describe('callSpeechSynthesizer → audio.durationSeconds', () => {
  let server: http.Server;
  let adapter: ReturnType<typeof createAiProvidersAdapter>;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', res); });
    const hostSuite = app.locals.hostSuite as HostAdapterSuite;
    adapter = createAiProvidersAdapter({
      runId: 'tts-duration-run', nodeId: 'voice', tenantId: 'default', attempt: 1,
      secrets: { 'my-openai': 'sk-test' }, policyResolver: hostSuite.providerPolicyResolver,
    });
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
  afterEach(() => { vi.restoreAllMocks(); });

  const synth = () => adapter.callSpeechSynthesizer({ provider: 'openai', credentialRef: 'my-openai', model: 'tts-1', voiceId: 'alloy', text: 'Hello there.' });

  it('reports the measured length of the synthesized MP3', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(syntheticMp3(100), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    const { audio } = await synth();
    expect(audio.mimeType).toBe('audio/mpeg');
    expect(audio.durationSeconds).toBeCloseTo(100 * 1152 / 44_100, 6);
  });

  it('leaves durationSeconds out when the audio cannot be measured', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(Buffer.from('opaque-audio-bytes'), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    const { audio } = await synth();
    expect(audio).not.toHaveProperty('durationSeconds');
  });
});
