/**
 * unique-kill: frontend/react/src/features/kb/KnowledgeBasePage.tsx — a search hit heading path joined innermost-first, or a missing page number drawn as Page 0
 *
 * Campaign Studio KNO-05 (part) — a search passage says where it sits in its
 * document and can open that document.
 *
 * Sabotages (each run, each red): the headings joined innermost-first reds 1; a
 * page of 0 drawn as "Page 0" reds 2. The page-level behaviour (no button for a
 * document that is not in the list; the button opening that document) is
 * witnessed in `readHonesty.test.tsx`, each by its own break.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import '../../../i18n/index.js';
import { HitSource } from '../KnowledgeBasePage.js';
import type { SearchHit } from '../kbClient.js';

vi.mock('../../knowledge-sync/KnowledgeSyncPanel.js', () => ({ KnowledgeSyncPanel: () => null }));

const hit = (over: Partial<SearchHit> = {}): SearchHit => ({ chunkId: 'k1', documentId: 'd1', title: 'Pricing guide', chunkIndex: 0, text: 'Plans start at $20.', score: 0.9, ...over });
afterEach(cleanup);

describe('KNO-05 — where a passage sits', () => {
  it('1. shows the headings outermost first, the page, and opens that document', () => {
    const onOpen = vi.fn();
    render(<HitSource hit={hit({ headingPath: ['Plans', ' Annual billing ', ''], pageNumber: 4 })} canOpen onOpen={onOpen} />);
    const line = screen.getByTestId('kb-hit-source');
    expect(line.textContent).toContain('In: Plans › Annual billing');
    expect(line.textContent).toContain('Page 4');
    fireEvent.click(screen.getByRole('button', { name: 'Open document: Pricing guide' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('2. a passage with no page or no headings says nothing about them', () => {
    render(<HitSource hit={hit({ headingPath: [], pageNumber: 0 })} canOpen onOpen={() => undefined} />);
    const line = screen.getByTestId('kb-hit-source');
    expect(line.textContent).not.toMatch(/Page/);
    expect(line.textContent).not.toMatch(/In:/);
    expect(screen.getByRole('button', { name: /open document/i })).toBeTruthy();
  });

  it('3. no button for a document that is not in the list; nothing at all when there is nothing to say', () => {
    const { container } = render(<HitSource hit={hit({ headingPath: ['Plans'] })} canOpen={false} onOpen={() => undefined} />);
    expect(screen.getByTestId('kb-hit-source').textContent).toBe('In: Plans');
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    const empty = render(<HitSource hit={hit()} canOpen={false} onOpen={() => undefined} />);
    expect(empty.container.innerHTML).toBe('');
    void container;
  });
});
