/**
 * ISS-062: dollar amounts in a chat reply stay text, and real math still renders.
 *
 * "$2,500 … $7,500" in one line used to render as one KaTeX formula: remark-math
 * reads a single `$` as an inline-math delimiter. A `$` directly before a digit
 * is now escaped first (chat/currencyDollars.ts).
 *
 * Red when MarkdownText stops passing its content through escapeCurrencyDollars
 * (the rendered case finds a .katex), or the helper stops skipping code spans or
 * `$$` display math.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { MessageRenderer } from '../MessageRenderer.js';
import { escapeCurrencyDollars } from '../currencyDollars.js';

afterEach(cleanup);

function md(content: string): HTMLElement {
  return render(<MemoryRouter><MessageRenderer content={content} markdown /></MemoryRouter>).container;
}

describe('dollar amounts in chat markdown', () => {
  it('renders two amounts in one line as text, not math', () => {
    const el = md('Plans run from $2,500 to $7,500 a month.');
    expect(el.querySelector('.katex')).toBeNull();
    expect(el.textContent).toContain('$2,500 to $7,500');
  });

  it('still renders inline math that starts with a letter', () => {
    const el = md('The area is $x^2 + y$ here.');
    expect(el.querySelector('.katex')).not.toBeNull();
  });

  it('still renders display math, including one starting with a digit', () => {
    const el = md('$$2x + 1$$');
    expect(el.querySelector('.katex')).not.toBeNull();
  });
});

describe('escapeCurrencyDollars', () => {
  it('escapes a $ before a digit', () => {
    expect(escapeCurrencyDollars('$5 and $10')).toBe('\\$5 and \\$10');
  });
  it('leaves an escaped $ and $$ display math alone', () => {
    expect(escapeCurrencyDollars('\\$5')).toBe('\\$5');
    expect(escapeCurrencyDollars('$$2x$$')).toBe('$$2x$$');
  });
  it('leaves inline code untouched', () => {
    expect(escapeCurrencyDollars('run `echo $1` for $5')).toBe('run `echo $1` for \\$5');
    expect(escapeCurrencyDollars('``a $2 b`` then $3')).toBe('``a $2 b`` then \\$3');
  });
  it('returns text without $ unchanged', () => {
    expect(escapeCurrencyDollars('no money here')).toBe('no money here');
  });
});
