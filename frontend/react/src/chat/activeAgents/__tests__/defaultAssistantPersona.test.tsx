/**
 * ISS-026: the default assistant's subline uses the brand's assistant name.
 *
 * The conversation rail and the phone tab show the lineup row's `persona` under
 * the default assistant. It was the fixed string "OpenWOP Assistant", so an
 * adopter's chat named the stock product whatever its assistant was called.
 *
 * Red when `persona` goes back to a fixed translation, or the hook stops
 * reading it from the row at render time.
 */
import { useState } from 'react';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { brand } from '../../../brand/brand.js';
import { STOCK_OPENWOP_IDENTITY } from '../../../brand/defaults.js';
import i18n from '../../../i18n/index.js';
import { useActiveAgents } from '../useActiveAgents.js';
import { DEFAULT_ASSISTANT_ROW, defaultAssistantPersona } from '../constants.js';
import type { ChatSession } from '../../types.js';

const original = brand.assistantName;
afterEach(() => { brand.assistantName = original; cleanup(); });

function lineupPersona(): string | undefined {
  const h = renderHook(() => {
    const [session, setSession] = useState<ChatSession>({ id: 's', title: 's', messages: [], createdAt: '2026-11-28' });
    return useActiveAgents(session, setSession);
  });
  return h.result.current.lineup[0]?.persona;
}

describe('default assistant persona', () => {
  it('a white-label assistant name replaces the stock label in the lineup', () => {
    brand.assistantName = 'Casa Concierge';
    expect(defaultAssistantPersona()).toBe('Casa Concierge');
    expect(DEFAULT_ASSISTANT_ROW.persona).toBe('Casa Concierge');
    expect(lineupPersona()).toBe('Casa Concierge');
  });

  it('the stock build keeps the translated default', () => {
    brand.assistantName = STOCK_OPENWOP_IDENTITY.assistantName;
    expect(lineupPersona()).toBe(i18n.t('chat:defaultAssistantPersona'));
  });

  it('a blank name falls back to the translated default', () => {
    brand.assistantName = '   ';
    expect(defaultAssistantPersona()).toBe(i18n.t('chat:defaultAssistantPersona'));
  });
});
