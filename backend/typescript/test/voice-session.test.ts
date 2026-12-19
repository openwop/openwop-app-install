/**
 * Live voice mode — route-level tests (ADR 0138 P1, finding #5).
 *
 * Boots the real app via createApp and drives the host-extension product surface
 * (`/v1/host/openwop-app/voice/session/*`) at the HTTP boundary — where authz,
 * the `voice` toggle gate, tenant binding, and the §F budget are observable.
 * Proves the live `streamRef` flips ADR 0109's `transcription_unsupported` into a
 * real `voice.*` turn: open → append utterance chunks → commit → CORE
 * `callTranscriber({audio:{streamRef}})` reads the buffer through the
 * `StreamAudioResolver` seam and emits the canonical taxonomy.
 *
 * Isolation: a second configured key (`k-voice-b` → tenant `voice-b`) is the
 * cross-tenant caller, so the "collapses cross-tenant" case uses a REAL session
 * of another tenant, not just a missing id. Every case seeds its own agent
 * profiles (no case depends on another's writes; shuffle-safe).
 * The session read (`getOpenVoiceSession`) fences a foreign caller THREE ways —
 * the tenant-keyed lookup, the row's `tenantId`, and the opener `subject` — and
 * the stream buffer re-checks its tenant on append. A single weakened check
 * stays green by design; the cross-tenant case is witnessed by removing the
 * lookup key and both row checks together (probe vo-crosstenant-r2), which
 * leaves only the buffer's "Voice stream not found." and so fails the literal.
 *
 * What the barge-in cases do NOT test: the §F "no synthesis_chunk after the
 * cancel" guard lives in `/speak` (it drops a reply superseded mid-synthesis);
 * the `/barge-in` response is a fixed two-event lifecycle, so asserting "no
 * synthesis_chunk" on it cannot fail. Those cases pin the lifecycle and that
 * the in-flight turn is cancelled.
 * Witnessed (grade-tests w63): client voiceId preferred → both W6 cases red;
 * per-turn agentId ignored → the board-voice cases red; the buffer tenant check
 * or budget removed → the budget case red; a trusted transcript → the commit
 * case red; a no-op session close → the end-session case red.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { errorCodeOf } from './helpers/errorEnvelope.js';
import { saveConfig, __clearToggleStore } from '../src/host/featureToggles/service.js';
import { voiceFeature } from '../src/features/voice/feature.js';
import { OpenwopError } from '../src/types.js';
import { appendStreamChunk, openStreamBuffer, __resetVoiceBuffers } from '../src/features/voice/voiceBuffers.js';
import { resolveAgentVoice } from '../src/features/voice/voiceSession.js';
import { upsertAgentProfile } from '../src/host/agentProfileService.js';

let BASE: string;
let server: http.Server;
const H = { authorization: 'Bearer dev-token', 'content-type': 'application/json' };
const H_OTHER = { authorization: 'Bearer k-voice-b', 'content-type': 'application/json' };
const post = (path: string, body?: unknown, headers: Record<string, string> = H) => fetch(`${BASE}${path}`, { method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_TEST_SEAM_ENABLED', 'OPENWOP_VOICE_MOCK', 'OPENWOP_API_KEYS'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const del = (path: string) => fetch(`${BASE}${path}`, { method: 'DELETE', headers: H });
const SESS = '/host/openwop-app/voice/session'; // ADR 0812 P3b: a migrated family
const b64 = (n: number, fill = 0x61) => Buffer.alloc(n, fill).toString('base64');

async function setVoice(status: 'on' | 'off'): Promise<void> {
  await saveConfig({ ...voiceFeature.toggleDefault!, status }, 'test');
}

type VoiceEvent = { type: string; payload: Record<string, unknown> };
type CommitOk = { finalText: string; atMs: number; events: VoiceEvent[]; nextStreamRef: string; turns: number };

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.OPENWOP_API_KEYS = 'dev-token:*,k-voice-b:voice-b';
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
  process.env.OPENWOP_VOICE_MOCK = 'true'; // deterministic transcription/TTS (no provider key) — voice mocks key on their own flag
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
}, 120_000);
afterAll(async () => {
  for (const k of ENV_KEYS) { const v = savedEnv[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await __clearToggleStore();
  if (server) await new Promise<void>((res) => server.close(() => res()));
});

describe('ADR 0138 P1 — live voice mode routes', () => {
  it('404s the bootstrap when the `voice` toggle is OFF (backend authority)', async () => {
    await setVoice('off');
    const res = await post(SESS, {});
    expect(res.status).toBe(404);
    // The canonical envelope carries the code in `error` (a flat code string).
    expect((await res.json() as { error?: string }).error).toBe('not_found');
  });

  it('opens a session + returns the transport descriptor when the toggle is ON', async () => {
    await setVoice('on');
    const res = await post(SESS, { mimeType: 'audio/webm' });
    expect(res.status).toBe(201);
    const j = await res.json() as { session: { sessionId: string; streamRef: string; status: string; turns: number }; transport: { kind: string; appendPath: string; commitPath: string } };
    expect(j.session.status).toBe('open');
    expect(j.session.streamRef).toMatch(/^vstream_/);
    expect(j.transport.kind).toBe('http-chunked');
    expect(j.transport.commitPath).toBe(`${SESS}/${j.session.sessionId}/commit`);
  });

  it('append → commit flips the live streamRef into a real voice.* turn (untrusted, committed at turn_commit)', async () => {
    await setVoice('on');
    const open = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    const id = open.session.sessionId;

    const ap = await post(`${SESS}/${id}/audio`, { audioChunk: b64(2048) });
    expect(ap.status).toBe(202);
    expect((await ap.json() as { bytes: number }).bytes).toBe(2048);

    const cm = await post(`${SESS}/${id}/commit`, {});
    expect(cm.status).toBe(200);
    const j = await cm.json() as CommitOk;
    // The buffered audio actually flowed through the resolver → managed-transcribe seam.
    expect(j.finalText).toBe('live transcript (2048 bytes)');
    expect(j.turns).toBe(1);
    expect(j.nextStreamRef).toMatch(/^vstream_/);
    // Canonical voice.* taxonomy on the durable log (C1).
    const types = j.events.map((e) => e.type);
    expect(types).toContain('voice.speech_start');
    expect(types).toContain('voice.transcript');
    expect(types).toContain('voice.turn_commit');
    // §F voice-transcript-untrusted: every transcript emission is marked untrusted.
    for (const e of j.events.filter((e) => e.type === 'voice.transcript')) {
      expect(e.payload.contentTrust).toBe('untrusted');
    }
  });

  it('400s a commit on an empty utterance (the resolver returns null — no over-claim)', async () => {
    await setVoice('on');
    const open = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    const cm = await post(`${SESS}/${open.session.sessionId}/commit`, {});
    expect(cm.status).toBe(400);
    expect(errorCodeOf(await cm.json())).toBe('invalid_request');
  });

  it('404s append/commit on an unknown session (§F — collapses cross-tenant, no existence oracle)', async () => {
    await setVoice('on');
    const missingAppend = await post(`${SESS}/does-not-exist/audio`, { audioChunk: b64(8) });
    expect(missingAppend.status).toBe(404);
    const NOT_FOUND = { error: 'not_found', message: 'Voice session not found.' };
    const missing = await missingAppend.json() as { error?: string; message?: string };
    expect({ error: missing.error, message: missing.message }).toEqual(NOT_FOUND);
    expect((await post(`${SESS}/does-not-exist/commit`, {})).status).toBe(404);

    // A REAL session of tenant `default`, addressed by tenant `voice-b`: the same
    // 404 body as a missing id (no existence oracle), and nothing is appended.
    const open = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    const id = open.session.sessionId;
    const foreignAppend = await post(`${SESS}/${id}/audio`, { audioChunk: b64(16) }, H_OTHER);
    expect(foreignAppend.status).toBe(404);
    // Compared against a LITERAL body (both sides would move together if one
    // route's refusal were compared with the other's); `details.sessionId`
    // echoes the requested id, so it is excluded.
    const foreign = await foreignAppend.json() as { error?: string; message?: string };
    expect({ error: foreign.error, message: foreign.message }).toEqual(NOT_FOUND);
    expect((await post(`${SESS}/${id}/commit`, {}, H_OTHER)).status).toBe(404);
    // Positive control: the owner's session is intact and empty (the foreign
    // chunk never landed), so the owner's commit is the empty-utterance 400.
    const ownerCommit = await post(`${SESS}/${id}/commit`, {});
    expect(ownerCommit.status).toBe(400);
    expect(errorCodeOf(await ownerCommit.json())).toBe('invalid_request');
  });

  it('fails closed past the per-utterance audio budget (§F TDoS) — unit, below the body-parser limit', () => {
    // Tested directly: a single 8MiB+ HTTP body is stopped earlier by the body
    // parser; the per-utterance CUMULATIVE budget is the buffer's own guard.
    __resetVoiceBuffers();
    const ref = openStreamBuffer('t1', 's1', 'audio/webm');
    expect(appendStreamChunk(ref, 't1', b64(4 * 1024 * 1024))).toBe(4 * 1024 * 1024);
    let code = '';
    try { appendStreamChunk(ref, 't1', b64(4 * 1024 * 1024 + 1)); } catch (e) { code = (e as OpenwopError).code; }
    expect(code).toBe('rate_limited');
    // §F voice-streamref-tenant-bound: another tenant cannot append to this handle.
    let crossCode = '';
    try { appendStreamChunk(ref, 't2', b64(8)); } catch (e) { crossCode = (e as OpenwopError).code; }
    expect(crossCode).toBe('not_found');
  });

  it('ends the session (204) and a later commit 404s', async () => {
    await setVoice('on');
    const open = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    const id = open.session.sessionId;
    expect((await del(`${SESS}/${id}`)).status).toBe(204);
    expect((await post(`${SESS}/${id}/commit`, {})).status).toBe(404);
  });
});

describe('ADR 0138 P2 — full-duplex: speak (TTS-out) + barge-in (§F)', () => {
  async function openSession(): Promise<string> {
    await setVoice('on');
    const j = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    return j.session.sessionId;
  }

  it('speaks the chat reply: streaming synthesis → audio asset + voice.synthesis_chunk', async () => {
    const id = await openSession();
    const res = await post(`${SESS}/${id}/speak`, { text: 'Your table for two is booked.' });
    expect(res.status).toBe(200);
    const j = await res.json() as { turnId: string; audio: { url: string; mimeType: string; voiceId: string }; events: VoiceEvent[] };
    expect(j.audio.url).toMatch(/\/assets\//);
    expect(j.audio.voiceId).toBe('default');
    expect(j.events.map((e) => e.type)).toContain('voice.synthesis_chunk');
  });

  it('400s a speak with no reply text', async () => {
    const id = await openSession();
    const res = await post(`${SESS}/${id}/speak`, { text: '   ' });
    expect(res.status).toBe(400);
    expect((await res.json() as { error?: string }).error).toBe('validation_error');
  });

  it('barge-in emits voice.barge_in → voice.cancelled (reason barge_in) and cancels the in-flight reply turn', async () => {
    const id = await openSession();
    const spoke = await (await post(`${SESS}/${id}/speak`, { text: 'A long-winded answer the user cuts off…' })).json() as { turnId: string };
    const res = await post(`${SESS}/${id}/barge-in`, { atMs: 500 });
    expect(res.status).toBe(200);
    const j = await res.json() as { events: VoiceEvent[]; cancelledTurn: string | null };
    // Exactly the two-event lifecycle (the response is fixed; see the header for
    // why "no synthesis_chunk" is not asserted here).
    expect(j.events.map((e) => e.type)).toEqual(['voice.barge_in', 'voice.cancelled']);
    expect(j.events.find((e) => e.type === 'voice.cancelled')?.payload.reason).toBe('barge_in');
    // The turn cancelled is the reply that was in flight.
    expect(j.cancelledTurn).toBe(spoke.turnId);
  });

  it('uses the per-agent voice (agentProfile.configParameters.voice.voiceId) for the spoken reply', async () => {
    await setVoice('on');
    // The voice lives in the existing agent-config seam (ADR 0031), set in agent settings.
    await upsertAgentProfile('default', 'voice-agent-1', {
      roleKey: 'worker',
      configParameters: { voice: { provider: 'elevenlabs', voiceId: 'rachel', credentialRef: 'my-11labs-key' } },
      autonomy: { specLevel: 'draft-only' },
    });
    // Direct resolver unit — the BYOK credentialRef (W1) is carried through.
    expect(await resolveAgentVoice('default', 'voice-agent-1')).toEqual({ provider: 'elevenlabs', voiceId: 'rachel', credentialRef: 'my-11labs-key' });
    expect(await resolveAgentVoice('default', undefined)).toBeNull();

    // End-to-end: a session bound to that agent speaks in that agent's voice.
    const open = await (await post(SESS, { agentId: 'voice-agent-1' })).json() as { session: { sessionId: string } };
    const res = await post(`${SESS}/${open.session.sessionId}/speak`, { text: 'Booked.' });
    expect(res.status).toBe(200);
    expect((await res.json() as { audio: { voiceId: string } }).audio.voiceId).toBe('rachel');
  });

  it('W6: the agent voice is authoritative — a client cannot override a scoped agent’s voiceId', async () => {
    await setVoice('on');
    await upsertAgentProfile('default', 'voice-agent-auth', {
      roleKey: 'worker',
      configParameters: { voice: { voiceId: 'rachel' } }, // managed default provider
      autonomy: { specLevel: 'draft-only' },
    });
    const open = await (await post(SESS, { agentId: 'voice-agent-auth' })).json() as { session: { sessionId: string } };
    // Client tries to override with a different voice — must be ignored.
    const res = await post(`${SESS}/${open.session.sessionId}/speak`, { text: 'Hi.', voiceId: 'client-voice' });
    expect(res.status).toBe(200);
    expect((await res.json() as { audio: { voiceId: string } }).audio.voiceId).toBe('rachel');
  });

  it('W1: a non-managed voice (ElevenLabs) with NO credentialRef fails with an honest, actionable error', async () => {
    await setVoice('on');
    await upsertAgentProfile('default', 'voice-agent-nokey', {
      roleKey: 'worker',
      configParameters: { voice: { provider: 'elevenlabs', voiceId: 'rachel' } }, // no credentialRef
      autonomy: { specLevel: 'draft-only' },
    });
    const open = await (await post(SESS, { agentId: 'voice-agent-nokey' })).json() as { session: { sessionId: string } };
    // Drop the voice mock for this case so /speak reaches the real provider-credential check
    // (it throws BEFORE any network — no managed key + no credentialRef).
    delete process.env.OPENWOP_VOICE_MOCK;
    try {
      const res = await post(`${SESS}/${open.session.sessionId}/speak`, { text: 'Booked.' });
      expect(res.status).toBe(400);
      expect(errorCodeOf(await res.json())).toBe('speech_synthesis_unsupported');
    } finally {
      process.env.OPENWOP_VOICE_MOCK = 'true';
    }
  });

  it('ADR 0304 P1: a per-turn `agentId` speaks in THAT agent’s voice (board voice mode)', async () => {
    await setVoice('on');
    await upsertAgentProfile('default', 'advisor-ada', {
      roleKey: 'worker',
      configParameters: { voice: { voiceId: 'ada-voice' } },
      autonomy: { specLevel: 'draft-only' },
    });
    await upsertAgentProfile('default', 'advisor-bo', {
      roleKey: 'worker',
      configParameters: { voice: { voiceId: 'bo-voice' } },
      autonomy: { specLevel: 'draft-only' },
    });
    // One session (bound to the chair) voices two different advisors' turns.
    const open = await (await post(SESS, { agentId: 'advisor-ada' })).json() as { session: { sessionId: string } };
    const sid = open.session.sessionId;
    const first = await post(`${SESS}/${sid}/speak`, { text: 'Round one.', agentId: 'advisor-ada' });
    expect((await first.json() as { audio: { voiceId: string } }).audio.voiceId).toBe('ada-voice');
    const second = await post(`${SESS}/${sid}/speak`, { text: 'Round two.', agentId: 'advisor-bo' });
    expect((await second.json() as { audio: { voiceId: string } }).audio.voiceId).toBe('bo-voice');
  });

  it('ADR 0304 P1: W6 holds per speaker — a client voiceId cannot override the named speaker’s configured voice', async () => {
    await setVoice('on');
    // Self-contained (this used to rely on the previous case's profile).
    await upsertAgentProfile('default', 'advisor-ada', {
      roleKey: 'worker',
      configParameters: { voice: { voiceId: 'ada-voice' } },
      autonomy: { specLevel: 'draft-only' },
    });
    const open = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    const res = await post(`${SESS}/${open.session.sessionId}/speak`, { text: 'Hi.', agentId: 'advisor-ada', voiceId: 'client-voice' });
    expect(res.status).toBe(200);
    expect((await res.json() as { audio: { voiceId: string } }).audio.voiceId).toBe('ada-voice');
  });

  it('ADR 0304 P1: an unknown per-turn agent falls back to the host default voice (no oracle, no 500)', async () => {
    await setVoice('on');
    const open = await (await post(SESS, {})).json() as { session: { sessionId: string } };
    const res = await post(`${SESS}/${open.session.sessionId}/speak`, { text: 'Hi.', agentId: 'nobody-here' });
    expect(res.status).toBe(200);
    expect((await res.json() as { audio: { voiceId: string } }).audio.voiceId).toBe('default');
  });

  it('barge-in with no reply in flight is a clean no-op (still emits the lifecycle, cancels nothing)', async () => {
    const id = await openSession();
    // No /speak → no active reply turn.
    const res = await post(`${SESS}/${id}/barge-in`, {});
    expect(res.status).toBe(200);
    const j = await res.json() as { events: VoiceEvent[]; cancelledTurn: string | null };
    expect(j.events.map((e) => e.type)).toEqual(['voice.barge_in', 'voice.cancelled']);
    expect(j.cancelledTurn).toBeNull(); // nothing was in flight
  });
});
