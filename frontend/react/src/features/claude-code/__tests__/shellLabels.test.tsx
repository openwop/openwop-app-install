/**
 * ADR 0785 D5 — the Claude Code copy that renders OUTSIDE the feature's pages.
 *
 * Prod 2026-12-16: the chat deck's New-tab menu showed the raw key
 * "terminalTabLabel". `routes.tsx` read it from the `claude-code` catalog, which
 * ADR 0490 loads only with the feature's own pages; nothing on /chat loads it.
 * The suite missed it because `src/test/i18n-setup.ts` preloads every lazy
 * catalog, so these tests take this one away again first.
 *
 * Red when: the menu or the ⌘K entry shows a key instead of copy while the
 * feature's catalog is not loaded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../../i18n/index.js';
import { loadEnNamespace } from '../../../i18n/resources.js';
import { TabStrip } from '../../../chat/tabDeck/TabStrip.js';
import { listDeckTabKinds } from '../../../chat/tabDeck/tabKindRegistry.js';
import { routeCommandsFor } from '../../../ui/commandContributions.js';
import '../routes.js';

beforeEach(() => {
  i18n.removeResourceBundle('en', 'claude-code');
  // The premise: with the catalog gone, its keys really do come back raw.
  expect(i18n.t('claude-code:terminalLoading')).toBe('terminalLoading');
});
afterEach(async () => {
  cleanup();
  i18n.addResourceBundle('en', 'claude-code', (await loadEnNamespace('claude-code'))!, true, true);
});

describe('Claude Code copy in the shell, before its catalog loads', () => {
  it('the New chat menu names the tab kind', () => {
    render(
      <TabStrip
        tabs={[]} activeSessionId={null} titleFor={() => 'x'}
        onFocus={vi.fn()} onClose={vi.fn()} onReorder={vi.fn()} onSetPinned={vi.fn()} onNewTab={vi.fn()}
        newTabKinds={listDeckTabKinds().map((k) => ({ kind: k.kind, label: k.label() }))}
        onNewTabOfKind={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /new tab/i }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['New chat', 'Claude Code']);
  });

  it('⌘K names "Open in Claude Code", its hint and its group', () => {
    const [cmd] = routeCommandsFor('/builder/wf_1').filter((c) => c.featureId === 'claude-code');
    expect(cmd).toMatchObject({
      label: 'Open in Claude Code',
      hint: 'Start your own Claude Code on this, in a new tab',
      group: 'Claude Code',
    });
  });
});
