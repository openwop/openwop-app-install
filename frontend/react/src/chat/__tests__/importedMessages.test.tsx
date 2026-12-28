/**
 * ADR 0992 D9 (architect H1): imported history says it is imported.
 *
 * The import writes `source:'import'` into each row's META, not its content.
 * `parsePersistedMessages` must surface it as `meta.imported`. Every imported
 * bubble then carries an "Imported" label, so an imported "assistant" reply never
 * passes for one this app's agent wrote. One note after the imported block says
 * the assistant never saw it (the next turn starts a fresh run; ADR 0992 D10).
 *
 * "Only there": the typed row's CONTENT envelope carries `source: 'import'` too,
 * so reading the provenance from content instead of row meta turns case 1 red.
 *
 * What turns each case red (witnessed, wave 78): dropping the
 * `rowMeta.source === 'import'` line in `hooks/chatSession/lib.ts` (case 1, and
 * cases 2–3 by construction); also reading `source` from the content (case 1);
 * dropping the label in `MessageBubble.tsx` (case 2); rendering the note after
 * every imported message instead of after the last (case 3).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { parsePersistedMessages } from '../hooks/chatSession/lib.js';
import { MessageFeed } from '../MessageFeed.js';
import type { ChatMessagePersisted } from '../../client/chatSessionsClient.js';

const FEED = { tenantId: 't-test', onResolveInterrupt: async () => {}, onOpenWorkflowProgress: () => {}, focusedWorkflowMessageId: null };
const IMPORT_META = JSON.stringify({ contentTrust: 'untrusted', source: 'import' });

/** Rows exactly as the importer writes them (closed envelope + import row meta). */
const imported = (id: string, role: 'user' | 'assistant', text: string): ChatMessagePersisted => ({
  messageId: id, sessionId: 's', role, meta: IMPORT_META, authorSubject: 'user:user:me', createdAt: '2026-10-27T10:00:00.000Z',
  content: JSON.stringify({ role, content: text, createdAt: '2026-10-27T10:00:00.000Z' }),
});
/** A typed row: no row meta. Its CONTENT claims `source: 'import'`, which must not count. */
const typed: ChatMessagePersisted = {
  messageId: 'n1', sessionId: 's', role: 'user', meta: null, authorSubject: 'user:user:me', createdAt: '2026-10-27T11:00:00.000Z',
  content: JSON.stringify({ role: 'user', content: 'a new question', source: 'import' }),
};

const realScrollIntoView = window.HTMLElement.prototype.scrollIntoView;
beforeEach(() => {
  cleanup();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterAll(() => { window.HTMLElement.prototype.scrollIntoView = realScrollIntoView; });

describe('ADR 0992 D9 — imported messages', () => {
  const messages = parsePersistedMessages([imported('i0', 'user', 'old question'), imported('i1', 'assistant', 'old answer'), typed]);

  it('surfaces the row-meta import provenance as meta.imported (and only there)', () => {
    expect(messages.map((m) => m.meta?.imported === true)).toEqual([true, true, false]);
  });

  it('labels every imported bubble', () => {
    render(<MessageFeed {...FEED} messages={messages} />);
    expect(screen.getAllByText('importedLabel')).toHaveLength(2);
  });

  it('notes once, after the imported block, that the assistant never saw it', () => {
    render(<MessageFeed {...FEED} messages={messages} />);
    const notes = screen.getAllByText('importedNotice');
    expect(notes).toHaveLength(1);
    const html = document.body.innerHTML;
    expect(html.indexOf('old answer')).toBeLessThan(html.indexOf('importedNotice'));
    expect(html.indexOf('importedNotice')).toBeLessThan(html.indexOf('a new question'));
  });
});

// #7814 — `encodeMessageForStore` saves a reply's whole `meta` in the ROW meta,
// and this parser restores only named fields. `heldCalls` was not one of them, so
// a reload lost the approval card of a request that was still pending.
describe('#7814 — held calls survive a reload', () => {
  const row = (meta: unknown): ChatMessagePersisted => ({
    messageId: 'a1', sessionId: 's', role: 'assistant', meta: JSON.stringify(meta), authorSubject: null, createdAt: '2026-12-26T10:00:00.000Z',
    content: JSON.stringify({ role: 'assistant', content: 'I need your approval.', createdAt: '2026-12-26T10:00:00.000Z' }),
  });
  const CALL = { askId: 'turn-1', toolName: 'openwop:boards.edit', requestedAt: '2026-12-26T10:00:00.000Z' };

  it('restores the saved held calls, with a settled outcome', () => {
    const [m] = parsePersistedMessages([row({ heldCalls: [CALL, { ...CALL, toolName: 'openwop:mail.send', outcome: 'refused', reason: 'not allowed' }] })]);
    expect(m!.meta?.heldCalls).toEqual([CALL, { ...CALL, toolName: 'openwop:mail.send', outcome: 'refused', reason: 'not allowed' }]);
  });

  it('drops malformed entries and an outcome it does not know; a row with none adds nothing', () => {
    const [m] = parsePersistedMessages([row({ heldCalls: [CALL, { askId: 1, toolName: 'x', requestedAt: 'y' }, 'nope', null, { ...CALL, toolName: 't2', outcome: 'exploded' }] })]);
    expect(m!.meta?.heldCalls).toEqual([CALL, { ...CALL, toolName: 't2' }]);
    expect(parsePersistedMessages([row({ heldCalls: 'no' })])[0]!.meta?.heldCalls).toBeUndefined();
    expect(parsePersistedMessages([row({ heldCalls: [{}] })])[0]!.meta?.heldCalls).toBeUndefined();
  });
});
