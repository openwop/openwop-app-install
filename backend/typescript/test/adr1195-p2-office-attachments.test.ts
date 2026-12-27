/**
 * ADR 1195 P2 — Word and Excel attachments in chat.
 *
 * Pins:
 *  1. every provider converter turns a DOCX/XLSX part into a marker naming the
 *     file, never bytes and never a throw, and needs no bytes to do it (a URL
 *     part on Gemini is not sent as a File API reference);
 *  2. the managed tool lane keeps the person's words when a turn has parts: an
 *     office file is its marker, an image is a one-line note (it used to map the
 *     whole message to `''`);
 *  3. an office-only turn is not an `attachment` for the model router (it needs
 *     no vision model); a PDF still is;
 *  4. the upload allow-list takes DOCX/XLSX only when the bytes are a zip, and
 *     the serve route downloads them;
 *  5. end to end: a turn carrying a real DOCX reaches an untrusted tool, which
 *     reads its text through the ADR 1195 seam.
 *
 * Sabotage notes: dropping the office check in `asInlinedText` reds 1 (the
 * string-only converter throws); restoring `''` in the tool loop's
 * `toChatMessage` reds 2; dropping the office exclusion in `hasAttachmentPart`
 * reds 3; dropping the zip signature reds 4's HTML case.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

const script = vi.hoisted(() => ({ calls: [] as string[], seenMessages: [] as unknown[] }));
vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return {
    ...actual,
    dispatchManagedToolsRound: vi.fn(async (req: { messages: unknown[] }) => {
      script.seenMessages.push(req.messages);
      const next = script.calls.shift();
      if (next) return { text: '', toolUses: [{ id: `c-${next}-${script.calls.length}`, name: next, input: {} }] };
      return { text: 'done', toolUses: [] };
    }),
  };
});

import { Document, Packer, Paragraph } from 'docx';
import {
  contentToText, contentToTextWithNotes, contentToAnthropicBlocks, contentToOpenAIBlocks, contentToGeminiParts,
  type ContentPart,
} from '../src/providers/dispatch.js';
import { hasAttachmentPart } from '../src/host/exchange/contentParts.js';
import { isAllowedUploadMime, storableContentType } from '../src/host/allowedUploadMime.js';
import { assetServeHeaders } from '../src/host/assetServeHeaders.js';
import { registerFeatureAgentTool } from '../src/host/agentToolProvider.js';
import { runConversationAgentToolTurn } from '../src/host/conversationToolLoop.js';
import { ensureConversationMeta } from '../src/host/conversationStore.js';
import { __setFileTextDefaultsForTests } from '../src/host/fileTextExtraction.js';
import { KB_FILE_TEXT } from '../src/features/kb/kbService.js';
import type { CurrentUserTurn } from '../src/host/currentUserTurn.js';
import type { ResolvedAgentManifest } from '../src/executor/agentRegistry.js';
import type { RunRecord } from '../src/types.js';
import type { ProviderPolicyResolver } from '../src/host/index.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const xlsxPart: ContentPart = { type: 'file', mimeType: XLSX, name: 'schedule.xlsx', url: 'https://app.example/assets/a/tok' };
/** The marker, written out by hand (not built by the converter). */
const MARKER = `\n\n[Attached file "schedule.xlsx" (${XLSX}): its contents are not included here. A tool that reads the person's attachments can read it; without one, say you cannot open this file.]\n`;

describe('ADR 1195 P2 — office parts reach every provider as a marker', () => {
  it('1. string, Anthropic, OpenAI and Gemini converters, with no bytes', () => {
    const turn: ContentPart[] = [{ type: 'text', text: 'Here:' }, xlsxPart];
    expect(contentToText(turn, 'MiniMax')).toBe('Here:' + MARKER);
    expect(contentToAnthropicBlocks(turn)).toEqual([{ type: 'text', text: 'Here:' }, { type: 'text', text: MARKER }]);
    expect(contentToOpenAIBlocks(turn)).toEqual([{ type: 'text', text: 'Here:' }, { type: 'text', text: MARKER }]);
    expect(contentToGeminiParts(turn)).toEqual([{ text: 'Here:' }, { text: MARKER }]);
  });

  it('2. the managed tool lane keeps the words, with a marker and a note', () => {
    const png: ContentPart = { type: 'image', mimeType: 'image/png', dataBase64: 'AAAA' };
    expect(contentToTextWithNotes([{ type: 'text', text: 'Use this.' }, xlsxPart, png]))
      .toBe('Use this.' + MARKER + '\n\n[Attached image (image/png): not shown on this model.]\n');
  });

  it('3. an office-only turn needs no vision model; a PDF still does', () => {
    expect(hasAttachmentPart([{ type: 'text', text: 'x' }, xlsxPart])).toBe(false);
    expect(hasAttachmentPart([xlsxPart, { type: 'file', mimeType: 'application/pdf', dataBase64: 'AAAA' }])).toBe(true);
  });

  it('4. uploads take DOCX/XLSX only as zips, and serve them as downloads', () => {
    expect(isAllowedUploadMime(DOCX) && isAllowedUploadMime(XLSX)).toBe(true);
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    expect(storableContentType(XLSX, zip)).toBe(XLSX);
    expect(storableContentType(DOCX, Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(assetServeHeaders(XLSX)['Content-Disposition']).toBe('attachment');
  });
});

describe('ADR 1195 P2 — a DOCX turn, end to end', () => {
  const TOOL = 'openwop:adr1195p2.read-schedule';
  const T = 't-1195-p2';
  const OWNER = 'owner-1195-p2';
  let seen: CurrentUserTurn | undefined;

  beforeAll(async () => {
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    const { initHostExtPersistence } = await import('../src/host/hostExtPersistence.js');
    const { openStorage } = await import('../src/storage/index.js');
    initHostExtPersistence(await openStorage('memory://'));
    __setFileTextDefaultsForTests(KB_FILE_TEXT); // ADR 1197: the seam's parser is the host's; the KB supplies only its defaults
    registerFeatureAgentTool({
      contentTrust: 'untrusted', contentOrigin: 'workspace', effect: 'read',
      def: { name: TOOL, description: 'ADR 1195 P2 probe', inputSchema: { type: 'object' } },
      run: async (_input, scope) => { seen = scope.userTurn; return { content: 'ok' }; },
    });
  });

  it('5. the model reads the words and the marker; the tool reads the text', async () => {
    const doc = new Document({ sections: [{ children: [new Paragraph('Foundation pour 2026-12-01')] }] });
    const bytes = await Packer.toBuffer(doc);
    const content: ContentPart[] = [
      { type: 'text', text: 'Builder schedule attached.' },
      { type: 'file', mimeType: DOCX, name: 'schedule.docx', dataBase64: Buffer.from(bytes).toString('base64') },
    ];
    const agent: ResolvedAgentManifest = {
      agentId: 'adr1195p2-agent', persona: 'P', modelClass: 'chat', systemPrompt: 'sp', toolAllowlist: [TOOL],
      packName: 'test.adr1195p2', packVersion: '0.0.1',
    };
    const session = 'sess-1195-p2';
    await ensureConversationMeta(T, session, { type: 'agent', ownerUserId: OWNER });
    const AT = '2026-01-01T00:00:00.000Z';
    const run: RunRecord = {
      runId: `r-${session}`, workflowId: 'adr1195p2.chat', tenantId: T, status: 'running',
      inputs: { credentialRef: 'managed:openwop-free' },
      metadata: { actingUserId: OWNER, chatSessionId: session },
      configurable: {}, createdAt: AT, updatedAt: AT,
    };
    const noPolicies: ProviderPolicyResolver = { resolveForRun: async () => [] };
    script.calls = [TOOL];
    script.seenMessages.length = 0;
    await runConversationAgentToolTurn({
      run, agent, systemPrompt: 'sp', history: [{ role: 'user', content }],
      runId: run.runId, nodeId: 'gate', conversationId: `${run.runId}:gate:0`, policyResolver: noPolicies,
      turnMessageId: `${run.runId}:gate:0:1:agent`, userTurnContent: content, callerPrincipal: OWNER,
    });
    const first = script.seenMessages[0] as Array<{ role: string; content: string }>;
    const user = first.find((m) => m.role === 'user');
    expect(user?.content).toContain('Builder schedule attached.');
    expect(user?.content).toContain('[Attached file "schedule.docx"');
    expect(user?.content).not.toContain('UEsDB'); // no zip bytes (base64 "PK\x03\x04")
    expect(seen?.attachments).toEqual([{ id: 'att-1', mimeType: DOCX, name: 'schedule.docx', bytes: expect.any(Number) }]);
    expect((await seen!.readAttachmentText('att-1')).text).toContain('Foundation pour 2026-12-01');
  });
});
