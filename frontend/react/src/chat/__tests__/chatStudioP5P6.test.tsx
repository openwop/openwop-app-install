/**
 * ADR 0768 P5 + P6 — the Pocket (launcher + non-modal popover over the ONE
 * embedded chat), mobile pane arbitration, and the compact composer.
 *
 * Breaks if: the Pocket stops passing `density="pocket"` / the agent / the context
 * label to the shared EmbeddedChatPanel; opening stops moving focus into the composer,
 * or closing (Esc or the close button) stops returning it to the launcher; closing
 * unmounts the conversation instead of hiding it (an unsent draft is lost); the chrome
 * stops portalling to <body> (the ADR 0768 correction: a page-arrival transform made
 * inline fixed children page-relative) or becomes modal; Mod+J stops toggling on Cmd
 * or on Ctrl; the mobile arbitration closes the wrong pane or acts above the
 * breakpoint; the compact composer stops folding its chips into the + menu.
 */
import { render, screen, fireEvent, act, renderHook, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChatPocket } from '../ChatPocket.js';
import { useMobilePaneArbitration } from '../workbench/useWorkbench.js';
import { ChatInput } from '../ChatInput.js';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_DOCKED_PANES_MIN_WIDTH, CHAT_FULL_SCREEN_QUERY, CHAT_MIN_COLUMN_WIDTH, CHAT_OVERLAY_PANES_QUERY, CHAT_PANE_MIN_WIDTH, chatLayoutForWidth, chatPanesForWidth } from '../lib/chatPaneLayout.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { name?: string }) => (o?.name ? `${k}:${o.name}` : k) }),
}));
const panelProps: Array<Record<string, unknown>> = [];
vi.mock('../EmbeddedChatPanel.js', () => ({
  EmbeddedChatPanel: (p: Record<string, unknown>) => { panelProps.push(p); return <textarea aria-label="composer" />; },
}));
vi.mock('../AgentMentionAutocomplete.js', () => ({ AgentMentionAutocomplete: () => null }));
vi.mock('../SlashAutocomplete.js', () => ({ SlashAutocomplete: () => null }));
vi.mock('../BoardMentionAutocomplete.js', () => ({ BoardMentionAutocomplete: () => null }));
vi.mock('../lib/workflowMentions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/workflowMentions.js')>()),
  refreshWorkflowMentionCache: vi.fn(async () => undefined),
}));


describe('ChatPocket', () => {
  it('opens the ONE embedded chat at pocket density, with the feature-stated scope', () => {
    panelProps.length = 0;
    render(<ChatPocket agentId="store" title="Store Assistant" contextLabel="your stores" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /pocketAsk:Store Assistant/ }));
    expect(screen.getByRole('dialog', { name: 'Store Assistant' }).hasAttribute('hidden')).toBe(false);
    expect(panelProps.at(-1)).toMatchObject({ agentId: 'store', density: 'pocket', contextLabel: 'your stores' });
  });

  it('moves focus in on open and back to the launcher on Esc', () => {
    render(<ChatPocket agentId="a" title="Helper" />);
    const launcher = screen.getByRole('button', { name: /pocketAsk:Helper/ });
    fireEvent.click(launcher);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('composer');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(launcher);
  });

  it('keeps the conversation mounted while closed (closing never discards the thread)', () => {
    panelProps.length = 0;
    render(<ChatPocket agentId="a" title="Helper" defaultOpen />);
    // The pocket now lives in the existing body portal, outside render.container.
    // Capture the actual nodes so the original hidden-but-mounted intent remains.
    const pocket = screen.getByRole('dialog', { name: 'Helper' });
    const composer = screen.getByRole('textbox', { name: 'composer' });
    if (!(composer instanceof HTMLTextAreaElement)) throw new Error('composer is not a textarea');
    fireEvent.change(composer, { target: { value: 'retained unsent draft' } });
    fireEvent.click(screen.getByRole('button', { name: /pocketClose:Helper/ }));
    expect(pocket.hasAttribute('hidden')).toBe(true);
    expect(pocket.querySelector('textarea')).not.toBeNull();
    expect(pocket.querySelector('textarea')).toBe(composer);
    expect(composer.isConnected).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /pocketAsk:Helper/ }));
    expect(screen.getByRole('dialog', { name: 'Helper' })).toBe(pocket);
    expect(screen.getByRole('textbox', { name: 'composer' })).toBe(composer);
    expect(composer.value).toBe('retained unsent draft');
  });

  it('places both launcher and dialog outside the feature section that owns page-arrival motion', () => {
    render(<main className="page-enter"><section aria-label="Feature content">
      <ChatPocket agentId="store" title="Store Assistant" contextLabel="current client" />
    </section></main>);
    const feature = screen.getByRole('region', { name: 'Feature content' });
    const launcher = screen.getByRole('button', { name: /pocketAsk:Store Assistant/ });
    expect(feature.contains(launcher)).toBe(false);
    expect(launcher.parentElement).toBe(document.body);
    fireEvent.click(launcher);
    const pocket = screen.getByRole('dialog', { name: 'Store Assistant' });
    expect(feature.contains(pocket)).toBe(false);
    expect(pocket.parentElement).toBe(document.body);
    expect(pocket.getAttribute('aria-modal')).toBe('false');
    expect(panelProps.at(-1)).toMatchObject({ agentId: 'store', density: 'pocket', contextLabel: 'current client' });
    // Structural portal proof only: jsdom cannot establish physical geometry.
  });

  it('default-open portal close restores the real launcher focus and unmount removes its chrome', () => {
    const { unmount } = render(<section aria-label="Feature content"><ChatPocket agentId="a" title="Helper" defaultOpen /></section>);
    const pocket = screen.getByRole('dialog', { name: 'Helper' });
    const composer = screen.getByRole('textbox', { name: 'composer' });
    expect(document.activeElement).toBe(composer);
    fireEvent.click(screen.getByRole('button', { name: /pocketClose:Helper/ }));
    const launcher = screen.getByRole('button', { name: /pocketAsk:Helper/ });
    expect(document.activeElement).toBe(launcher);
    expect(pocket.hasAttribute('hidden')).toBe(true);
    unmount();
    expect(pocket.isConnected).toBe(false);
    expect(launcher.isConnected).toBe(false);
  });

  it('toggles with Mod+J', () => {
    render(<ChatPocket agentId="a" title="Helper" />);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', metaKey: true })); });
    expect(screen.getByRole('dialog', { name: 'Helper' }).hasAttribute('hidden')).toBe(false);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true })); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('useMobilePaneArbitration', () => {
  const setup = (isMobile: boolean) => {
    const closeRail = vi.fn();
    const closeWorkbench = vi.fn();
    const hook = renderHook(
      ({ rail, wb }: { rail: boolean; wb: boolean }) => useMobilePaneArbitration(isMobile, rail, wb, closeRail, closeWorkbench),
      { initialProps: { rail: false, wb: false } },
    );
    return { ...hook, closeRail, closeWorkbench };
  };

  it('opening the workbench over an open rail closes the rail', () => {
    const h = setup(true);
    h.rerender({ rail: true, wb: false });
    h.rerender({ rail: true, wb: true });
    expect(h.closeRail).toHaveBeenCalledOnce();
    expect(h.closeWorkbench).not.toHaveBeenCalled();
  });

  it('opening the rail over an open workbench closes the workbench', () => {
    const h = setup(true);
    h.rerender({ rail: false, wb: true });
    h.rerender({ rail: true, wb: true });
    expect(h.closeWorkbench).toHaveBeenCalledOnce();
    expect(h.closeRail).not.toHaveBeenCalled();
  });

  it('does nothing above the mobile breakpoint', () => {
    const h = setup(false);
    h.rerender({ rail: true, wb: true });
    expect(h.closeRail).not.toHaveBeenCalled();
    expect(h.closeWorkbench).not.toHaveBeenCalled();
  });
});

describe('compact composer', () => {
  it('folds the sigil chips into the + menu', () => {
    render(<ChatInput onSend={vi.fn()} compact boardSigil />);
    expect(screen.queryByRole('button', { name: 'sigilWorkflowAria' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'composerMoreActions' }));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent?.trim())).toEqual(['attachFile', 'sigilWorkflowAria', 'sigilAgentAria', 'sigilBoardAria']);
  });

  it('keeps the visible chips on a wide composer', () => {
    render(<ChatInput onSend={vi.fn()} />);
    // A visible chip in the composer row, not a menu entry.
    expect(screen.getByRole('button', { name: 'sigilWorkflowAria' }).classList.contains('chatinput-sigil-btn')).toBe(true);
    expect(screen.queryByRole('button', { name: 'composerMoreActions' })).toBeNull();
  });
});

// ── Folded from chatPaneLayout.test.tsx (test-file cap) ──
describe('chatPaneLayout', () => {
/**
 * ADR 1267 CHAT-7 (owner decision 2026-12-22) — the chat's layout by width:
 * under 840px it opens full screen, from 840px as a side pane beside the page
 * (the Material 3 expanded window class, ADR 1350).
 *
 * Claims:
 *  1. The script rule (`chatLayoutForWidth`, the query) flips between 839 and 840.
 *  2. The stylesheet flips at the same pair: the `.chat-pocket` rules that apply
 *     at 839 make it full width; at 840 it is `--chat-pane-w` wide and the shell
 *     gives up that much at its inline end. Known positive: the same evaluator
 *     reads the pre-decision stylesheet (a 639px phone sheet, a 420px floating
 *     card) as NOT full screen at 839, so a revert turns the case red.
 *  3. The breakpoint gate (`scripts/check-breakpoints.mjs`) passes with 839/840.
 *  4. Focus: opening moves focus into the chat and Esc returns it to the launcher,
 *     in both layouts; full screen makes the page's <main> inert (pane does not);
 *     shrinking under 840 with focus on the page pulls focus into the chat, and
 *     focus already inside stays put across the switch.
 *
 * Ceiling: jsdom has no layout and no matchMedia; the stub below evaluates the
 * simple `(max-width|min-width: Npx)` queries against a set width. Real geometry
 * is covered by the viewport e2e (`e2e/viewport.spec.ts`, pocket clearance).
 *
 * Breaks if: the 840 constant, the query or the CSS media pair moves; the pane
 * stops reserving its width; the inert cover or the focus moves are dropped.
 */



const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf8');

/** The declarations every `.chat-pocket { … }` rule applies at `width`: top-level
 *  rules always, `@media` rules when their width condition holds. Only the
 *  `.chat-pocket` selector itself is read (not the launcher or the `[hidden]` rule). */
function pocketAt(css: string, width: number): Record<string, string> {
  const out: Record<string, string> = {};
  const holds = (prelude: string): boolean => {
    if (/prefers-reduced-motion/.test(prelude)) return false;
    const max = /max-width:\s*(\d+)px/.exec(prelude);
    const min = /min-width:\s*(\d+)px/.exec(prelude);
    return (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]));
  };
  const apply = (body: string): void => {
    for (const m of body.matchAll(/(?:^|[\s}])\.chat-pocket\s*\{([^}]*)\}/g)) {
      for (const d of (m[1] ?? '').split(';')) {
        const i = d.indexOf(':');
        if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
      }
    }
  };
  // Split into top-level chunks and @media blocks (one nesting level).
  let i = 0;
  let top = '';
  while (i < css.length) {
    const at = css.indexOf('@media', i);
    if (at < 0) { top += css.slice(i); break; }
    top += css.slice(i, at);
    const open = css.indexOf('{', at);
    let depth = 0;
    let j = open;
    for (; j < css.length; j++) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}' && --depth === 0) break;
    }
    const prelude = css.slice(at, open);
    const body = css.slice(open + 1, j);
    // Keep source order: flush top-level text seen so far, then the block.
    apply(top); top = '';
    if (holds(prelude)) apply(body);
    i = j + 1;
  }
  apply(top);
  return out;
}

const fullScreen = (d: Record<string, string>): boolean => d['inline-size'] === '100%' && d['inset-inline'] === '0';

describe('CHAT-7 width rule', () => {
  it('the script rule is full screen at 839 and a pane at 840', () => {
    expect(CHAT_PANE_MIN_WIDTH).toBe(840);
    expect(chatLayoutForWidth(839)).toBe('full-screen');
    expect(chatLayoutForWidth(840)).toBe('pane');
    expect(chatLayoutForWidth(375)).toBe('full-screen');
    expect(chatLayoutForWidth(1200)).toBe('pane');
    expect(CHAT_FULL_SCREEN_QUERY).toBe(`(max-width: ${CHAT_PANE_MIN_WIDTH - 1}px)`);
  });

  it('the stylesheet flips the pocket at the same pair', () => {
    const css = read('../../styles/global.css');
    const at839 = pocketAt(css, 839);
    const at840 = pocketAt(css, 840);
    expect(fullScreen(at839)).toBe(true);
    expect(at839['inset-block-start']).toBe('0');
    expect(fullScreen(at840)).toBe(false);
    expect(at840['inline-size']).toBe('var(--chat-pane-w)');
    expect(at840['inset-inline-end']).toBe('0');
    // Both keep the bottom reserve (the navigation bar and a tutorial offer).
    for (const d of [at839, at840]) expect(d['inset-block-end']).toBe('var(--chat-pocket-bottom-reserve)');
    // The pane sits beside the page: the shell gives up its width, only from 840.
    expect(css).toMatch(/@media \(min-width: 840px\) \{[^@]*body:has\(\.chat-pocket:not\(\[hidden\]\)\) \.app-shell \{ padding-inline-end: var\(--chat-pane-w\); \}/);
  });

  // ADR 1377. Sabotage: put the room inside the phone block only → red.
  it('the launcher leaves room under a table at every width, and only there', () => {
    const css = read('../../styles/global.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /\n(body:has\(> \.chat-pocket-launcher:not\(\[hidden\]\)\) \.app-main:has\([^{]*)::after \{([^}]*)\}/.exec(css); // at the start of a line: in no @media block
    expect(rule?.[1]).toContain('.app-main:has(:is(.table-scroll, .data-table))');
    expect(rule?.[2]).toMatch(/block-size: calc\(56px \+/);
    expect(rule?.[2]).toMatch(/display: block/);
  });

  it('known positive: the pre-decision stylesheet is not full screen at 839', () => {
    const before = `.chat-pocket { position: fixed; inline-size: min(420px, calc(100vw - 2 * var(--space-5))); }
@media (max-width: 639px) {
  .chat-pocket { inset-inline: 0; inline-size: 100%; }
}`;
    expect(fullScreen(pocketAt(before, 639))).toBe(true);
    expect(fullScreen(pocketAt(before, 839))).toBe(false);
  });

  /** The amendment (2026-12-23): at 840 the docked rail left the thread ~250px. */
  it('the side panes overlay the thread from 840 to 1199 and dock from 1200', () => {
    expect(CHAT_DOCKED_PANES_MIN_WIDTH).toBe(1200);
    expect(chatPanesForWidth(840)).toBe('overlay');
    expect(chatPanesForWidth(1199)).toBe('overlay');
    expect(chatPanesForWidth(1200)).toBe('docked');
    expect(CHAT_OVERLAY_PANES_QUERY).toBe(`(max-width: ${CHAT_DOCKED_PANES_MIN_WIDTH - 1}px)`);
    const tokens = read('../../styles/foundations/tokens.css');
    const px = (name: string): number => Number(new RegExp(`--${name}:\\s*(\\d+)px`).exec(tokens)?.[1]);
    // At 840 beside the expanded drawer the thread keeps the usable minimum; docking
    // the rail there (the old rule) did not.
    expect(840 - px('sidebar-w')).toBeGreaterThanOrEqual(CHAT_MIN_COLUMN_WIDTH);
    expect(840 - px('sidebar-w') - px('leftrail-w')).toBeLessThan(CHAT_MIN_COLUMN_WIDTH);
    // And at 1200 the docked rail still leaves it.
    expect(1200 - px('sidebar-w') - px('leftrail-w')).toBeGreaterThanOrEqual(CHAT_MIN_COLUMN_WIDTH);
    const css = read('../../styles/global.css');
    for (const cls of ['leftrail-aside--overlay', 'workbench-aside--overlay']) {
      const body = new RegExp(`\\.${cls} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
      expect(body).toMatch(/position: absolute/);
      expect(body).toMatch(/inset-block: 0/);
    }
  });

  it('the breakpoint gate allows the 839/840 pair', () => {
    const out = execFileSync('node', [resolve(here, '../../../scripts/check-breakpoints.mjs')], { encoding: 'utf8' });
    expect(out).toMatch(/✓ check-breakpoints/);
    const gate = read('../../../scripts/check-breakpoints.mjs');
    expect(gate).toMatch(/const VOCABULARY = \[[^\]]*\b840\b[^\]]*\]/);
  });
});

/** A matchMedia stub that evaluates `(max-width|min-width: Npx)` against `width`
 *  and notifies subscribers when `resize` moves it. */
function stubWindow(initial: number): { resize: (w: number) => void } {
  let width = initial;
  const listeners = new Set<() => void>();
  const matches = (q: string): boolean => {
    const max = /max-width:\s*(\d+)px/.exec(q);
    const min = /min-width:\s*(\d+)px/.exec(q);
    return (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]));
  };
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      get matches() { return matches(query); },
      media: query,
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    }),
  });
  return { resize: (w) => { width = w; act(() => { for (const fn of [...listeners]) fn(); }); } };
}

function mountPage(): { main: HTMLElement; pageButton: HTMLButtonElement } {
  render(
    <main id="main-content">
      <button type="button">Page action</button>
      <ChatPocket agentId="a" title="Helper" />
    </main>,
  );
  return { main: document.getElementById('main-content') as HTMLElement, pageButton: screen.getByRole('button', { name: 'Page action' }) as HTMLButtonElement };
}

describe('CHAT-7 focus across the two layouts', () => {
  afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'matchMedia'); });

  for (const [width, layout] of [[839, 'full-screen'], [840, 'pane']] as const) {
    it(`at ${width}px: ${layout}; focus goes in on open and back on Esc`, () => {
      stubWindow(width);
      const { main } = mountPage();
      const launcher = screen.getByRole('button', { name: /pocketAsk:Helper/ });
      fireEvent.click(launcher);
      const pocket = screen.getByRole('dialog', { name: 'Helper' });
      expect(pocket.getAttribute('data-layout')).toBe(layout);
      expect(pocket.getAttribute('aria-modal')).toBe('false');
      expect(document.activeElement).toBe(screen.getByLabelText('composer'));
      // Full screen covers the page: it is inert; a pane leaves it usable.
      expect(main.hasAttribute('inert')).toBe(layout === 'full-screen');
      fireEvent.keyDown(screen.getByLabelText('composer'), { key: 'Escape' });
      expect(pocket.hasAttribute('hidden')).toBe(true);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /pocketAsk:Helper/ }));
      expect(main.hasAttribute('inert')).toBe(false);
    });
  }

  it('shrinking under 840 with focus on the page pulls focus into the chat; growing frees the page', () => {
    const win = stubWindow(1024);
    const { main, pageButton } = mountPage();
    fireEvent.click(screen.getByRole('button', { name: /pocketAsk:Helper/ }));
    const pocket = screen.getByRole('dialog', { name: 'Helper' });
    // The pane is non-modal: the person goes back to the page.
    pageButton.focus();
    expect(document.activeElement).toBe(pageButton);
    win.resize(839);
    expect(pocket.getAttribute('data-layout')).toBe('full-screen');
    expect(document.activeElement).toBe(screen.getByLabelText('composer'));
    expect(main.hasAttribute('inert')).toBe(true);
    win.resize(840);
    expect(pocket.getAttribute('data-layout')).toBe('pane');
    expect(main.hasAttribute('inert')).toBe(false);
    // Focus inside the chat stays where it is across the switch.
    expect(document.activeElement).toBe(screen.getByLabelText('composer'));
  });

  it('focus already inside the chat stays put when it goes full screen', () => {
    const win = stubWindow(900);
    mountPage();
    fireEvent.click(screen.getByRole('button', { name: /pocketAsk:Helper/ }));
    const close = screen.getByRole('button', { name: /pocketClose:Helper/ });
    close.focus();
    win.resize(700);
    expect(document.activeElement).toBe(close);
  });

  it('does not lift an inert set by another owner', () => {
    stubWindow(600);
    const { main } = mountPage();
    main.setAttribute('inert', '');
    fireEvent.click(screen.getByRole('button', { name: /pocketAsk:Helper/ }));
    fireEvent.click(screen.getByRole('button', { name: /pocketClose:Helper/ }));
    expect(main.hasAttribute('inert')).toBe(true);
  });
});
});
