/**
 * <DataTable> — the one tabular-data primitive. What this file guards, and what
 * breaks if it fails:
 *   - key/value semantics: an opt-in `rowHeader` column renders `th scope=row`
 *     and the caption names the table (screen readers announce "host, row header");
 *   - JSUX-LIST-1 (filter half): a case-insensitive filter over EVERY column's
 *     sortValue projection (or a caller `textOf`); a filter with no hits is a
 *     DISTINCT "no rows match" state, never the `empty` slot that claims "no data
 *     yet" (the failure-as-empty family); results are announced once, debounced,
 *     through the shell live region (WCAG 4.1.3);
 *   - stacked headers glue a spaced connector to the word before it, so it cannot
 *     orphan onto its own line, and leave headers verbatim when off;
 *   - CSM R3: a null sortValue sinks LAST in both directions;
 *   - ADR 1353 (the stylesheet half, resolved over the real sheets below): a
 *     right or centred column's header aligns with its column, a row header is
 *     styled like the body cells beside it (both densities, the phone cards,
 *     stock and app scope), and fields in cells fill them while checkboxes keep
 *     their size. Sabotage that turns it red: restoring `text-align: start` on
 *     `.data-table thead th`, or the bare `tbody td` selector in either sheet.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataTable, type DataColumn } from '../DataTable.js';
import { announce } from '../announce.js';

vi.mock('../announce.js', () => ({ announce: vi.fn() }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

interface Row { id: string; name: string }
const rows: Row[] = [{ id: 'a', name: 'Alpha' }];
const rowKey = (r: Row): string => r.id;

const cols: DataColumn<Row>[] = [
  { key: 'name', header: 'Compliance / legislative risk', render: (r) => r.name },
  { key: 'intake', header: 'Intake & evidence', render: () => 'x' },
  { key: 'plain', header: 'Return on investment', render: () => 'y' },
];

const NBSP = '\u00A0';
const headerTexts = (root: HTMLElement): string[] =>
  Array.from(root.querySelectorAll('thead th')).map((th) => th.textContent ?? '');

describe('semantic key/value tables', () => {
  it('renders an opt-in row-header column and an accessible caption', () => {
    render(<DataTable caption="Identity" rows={[{ key: 'host', value: 'openwop' }]} rowKey={(r) => r.key} columns={[
      { key: 'key', header: 'Field', rowHeader: true, render: (r) => r.key },
      { key: 'value', header: 'Value', render: (r) => r.value },
    ]} />);
    expect(screen.getByRole('rowheader', { name: 'host' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Identity' })).toBeTruthy();
  });
});

describe('filterable (JSUX-LIST-1 filter half)', () => {
  const rows = [
    { id: '1', name: 'Alpha Corp', stage: 'applied' },
    { id: '2', name: 'Beta LLC', stage: 'screening' },
    { id: '3', name: 'Gamma Inc', stage: 'applied' },
  ];
  const columns = [
    { key: 'name', header: 'Name', sortValue: (r: typeof rows[number]) => r.name, render: (r: typeof rows[number]) => r.name },
    { key: 'stage', header: 'Stage', sortValue: (r: typeof rows[number]) => r.stage, render: (r: typeof rows[number]) => r.stage },
  ];

  it('narrows rows case-insensitively over sortValue projections; clearing restores', () => {
    render(<DataTable rows={rows} columns={columns} rowKey={(r) => r.id} filterable={{ placeholder: 'Filter…' }} />);
    const input = screen.getByRole('searchbox', { name: 'Filter…' });
    // Upper-case query against mixed-case data: both sides are case-folded.
    fireEvent.change(input, { target: { value: 'BETA' } });
    expect(screen.queryByText('Alpha Corp')).toBeNull();
    expect(screen.getByText('Beta LLC')).toBeTruthy();
    // A value only the SECOND column's projection carries (stage) — every
    // column is searched, not just the first.
    fireEvent.change(input, { target: { value: 'screening' } });
    expect(screen.getByText('Beta LLC')).toBeTruthy();
    expect(screen.queryByText('Alpha Corp')).toBeNull();
    expect(screen.queryByText('Gamma Inc')).toBeNull();
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByText('Alpha Corp')).toBeTruthy();
    expect(screen.getByText('Gamma Inc')).toBeTruthy();
  });

  it('zero matches renders the DISTINCT no-match state — never the empty slot', () => {
    render(
      <DataTable rows={rows} columns={columns} rowKey={(r) => r.id}
        filterable={{ placeholder: 'Filter…' }} empty={<p>no data yet</p>} />,
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter…' }), { target: { value: 'zzz' } });
    expect(screen.getByText(/no rows match/i)).toBeTruthy();
    expect(screen.queryByText('no data yet')).toBeNull(); // never the empty-slot claim
  });

  it('an EMPTY rows array renders the empty slot and no filter input (nothing to filter)', () => {
    const noRows: typeof rows = [];
    render(
      <DataTable rows={noRows} columns={columns} rowKey={(r) => r.id}
        filterable={{ placeholder: 'Filter…' }} empty={<p>no data yet</p>} />,
    );
    expect(screen.getByText('no data yet')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('filter results are ANNOUNCED via the global live region (debounced) — both the count and the no-match case', () => {
    // The visible no-match <p> deliberately has NO role="status": a live
    // region born WITH its text announces unreliably (repo doctrine); the
    // announcement rides announce() → the always-mounted GlobalLiveRegion.
    vi.useFakeTimers();
    try {
      render(<DataTable rows={rows} columns={columns} rowKey={(r) => r.id} filterable={{ placeholder: 'Filter…' }} />);
      const input = screen.getByRole('searchbox', { name: 'Filter…' });
      fireEvent.change(input, { target: { value: 'b' } });
      vi.advanceTimersByTime(200);
      expect(announce).not.toHaveBeenCalled(); // debounce: nothing mid-typing
      // A keystroke inside the window RESTARTS it: the 'b' announcement is dropped.
      fireEvent.change(input, { target: { value: 'beta' } });
      vi.advanceTimersByTime(200);
      expect(announce).not.toHaveBeenCalled(); // 400 ms since 'b', 200 since 'beta'
      vi.advanceTimersByTime(200);
      expect(announce).toHaveBeenCalledTimes(1); // one settled announcement
      expect(announce).toHaveBeenCalledWith('1 row matches.');
      fireEvent.change(input, { target: { value: 'zzz' } });
      vi.advanceTimersByTime(400);
      expect(announce).toHaveBeenLastCalledWith('No rows match “zzz”.');
      expect(screen.getByText(/no rows match/i).getAttribute('role')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a custom textOf projection matches text sortValue cannot see', () => {
    render(
      <DataTable rows={rows} columns={columns} rowKey={(r) => r.id}
        filterable={{ placeholder: 'Filter…', textOf: (r) => `${r.name} ${r.id === '2' ? 'special' : ''}` }} />,
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter…' }), { target: { value: 'special' } });
    expect(screen.getByText('Beta LLC')).toBeTruthy();
    expect(screen.queryByText('Alpha Corp')).toBeNull();
  });
});

describe('DataTable stacked headers', () => {
  it('glues a spaced connector to the preceding word with a non-breaking space so it cannot orphan', () => {
    const { container } = render(<DataTable<Row> rows={rows} rowKey={rowKey} columns={cols} stackHeaders />);
    const texts = headerTexts(container);
    // the space BEFORE the connector becomes U+00A0; the space after stays ordinary
    expect(texts).toContain(`Compliance${NBSP}/ legislative risk`);
    expect(texts).toContain(`Intake${NBSP}& evidence`);
    // a title with no spaced connector is untouched (no stray nbsp)
    expect(texts).toContain('Return on investment');
  });

  it('leaves headers verbatim (ordinary spaces, no nbsp) when stackHeaders is off', () => {
    const { container } = render(<DataTable<Row> rows={rows} rowKey={rowKey} columns={cols} />);
    const texts = headerTexts(container);
    expect(texts).toContain('Compliance / legislative risk');
    expect(texts).toContain('Intake & evidence');
    expect(texts.join('')).not.toContain(NBSP);
  });
});

describe('R3 (CSM review follow-up) — null sortValue sinks LAST in BOTH directions', () => {
  const rows = [
    { id: 'b', when: '2026-02-01' },
    { id: 'none', when: null },
    { id: 'a', when: '2026-01-01' },
  ];
  const cols = [{
    key: 'when', header: 'When',
    render: (r: { id: string; when: string | null }) => r.when ?? '—',
    sortValue: (r: { id: string; when: string | null }) => r.when,
  }];
  const ids = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll('tbody tr td:first-child')).map((td) => td.textContent ?? '');

  it('ascending: dated rows in order, the null row LAST (never first)', () => {
    const { container } = render(
      <DataTable columns={cols} rows={rows} rowKey={(r) => r.id}
        initialSort={{ key: 'when', dir: 'asc' }} />,
    );
    expect(ids(container)).toEqual(['2026-01-01', '2026-02-01', '—']);
  });

  it('descending: the null row STILL last — "no value" is not a far-future value', () => {
    const { container } = render(
      <DataTable columns={cols} rows={rows} rowKey={(r) => r.id}
        initialSort={{ key: 'when', dir: 'desc' }} />,
    );
    expect(ids(container)).toEqual(['2026-02-01', '2026-01-01', '—']);
  });
});

// ── ADR 1353: the shared table's stylesheet, resolved ──
/**
 * A small cascade model over the real stylesheets, in index.css order. jsdom's
 * own selector engine mis-reads the `:where(:not(list))` and `:has(list)`
 * forms these sheets use and does not apply specificity, so selectors are
 * matched and weighed here. Ceiling: sibling combinators never match, dynamic
 * pseudo-classes (:hover, :focus, :disabled, :nth-*) never match, `:has()` asks
 * the document, and only top-level rules plus `@media (max-width: 640px)` (when
 * the case is a phone) are read; other at-rules are skipped. User-agent styles
 * are not modelled, so each case compares author declarations.
 */
describe('DataTable stylesheet (ADR 1353)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const SHEETS = ['global.css', 'primitives/material3.css', 'primitives/material3-surfaces.css', 'primitives/material3-selection.css']
    .map((f) => readFileSync(resolve(here, '../../styles', f), 'utf8'));
  type Decl = { prop: string; value: string; important: boolean };
  type Rule = { selectors: string[]; decls: Decl[]; media: string[]; order: number };

  const splitTop = (text: string, sep: string): string[] => {
    const out: string[] = [];
    let depth = 0; let quote = ''; let cur = '';
    for (const ch of text) {
      if (quote) { if (ch === quote) quote = ''; cur += ch; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const parseSheet = (css: string, media: string[], out: Rule[]): void => {
    const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      let depth = 0; let close = open;
      for (; close < text.length; close++) {
        if (text[close] === '{') depth++;
        else if (text[close] === '}' && --depth === 0) break;
      }
      const prelude = text.slice(i, open).trim();
      const body = text.slice(open + 1, close);
      if (prelude.startsWith('@media')) parseSheet(body, [...media, prelude.slice(6).trim()], out);
      else if (!prelude.startsWith('@') && !body.includes('{')) {
        const decls = splitTop(body, ';').flatMap((d) => {
          const c = d.indexOf(':');
          if (c < 0) return [];
          const raw = d.slice(c + 1).trim();
          return [{ prop: d.slice(0, c).trim(), value: raw.replace(/\s*!important$/, '').replace(/\s+/g, ' '), important: /!important$/.test(raw) }];
        });
        out.push({ selectors: splitTop(prelude, ','), decls, media, order: out.length });
      }
      i = close + 1;
    }
  };
  const ruleSet = (extra = ''): Rule[] => {
    const out: Rule[] = [];
    if (extra) parseSheet(extra, [], out);
    for (const css of SHEETS) parseSheet(css, [], out);
    return out;
  };

  /** Top-level compounds and the combinators between them. */
  const complex = (sel: string): Array<{ compound: string; comb: string }> => {
    const out: Array<{ compound: string; comb: string }> = [];
    let depth = 0; let quote = ''; let cur = ''; let comb = '';
    const flush = (): void => { if (cur) { out.push({ compound: cur, comb }); cur = ''; comb = ' '; } };
    for (const ch of sel.trim()) {
      if (quote) { if (ch === quote) quote = ''; cur += ch; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      if (ch === '(' || ch === '[') depth++;
      if (ch === ')' || ch === ']') depth--;
      if (depth === 0 && !quote && /[\s>+~]/.test(ch)) {
        flush();
        if (ch !== ' ' && ch !== '\n' && ch !== '\t') comb = ch;
        continue;
      }
      cur += ch;
    }
    flush();
    if (out[0]) out[0].comb = '';
    return out;
  };
  /** Simple selectors of a compound: [kind, name, args]. */
  const simples = (compound: string): Array<[string, string, string]> => {
    const out: Array<[string, string, string]> = [];
    let i = 0;
    const ident = (): string => { const m = /^-?[\w-]+/.exec(compound.slice(i)); i += m?.[0].length ?? 0; return m?.[0] ?? ''; };
    const group = (o: string, c: string): string => {
      let depth = 0; const start = i;
      for (; i < compound.length; i++) {
        if (compound[i] === o) depth++;
        else if (compound[i] === c && --depth === 0) { i++; break; }
      }
      return compound.slice(start + 1, i - 1);
    };
    while (i < compound.length) {
      const ch = compound[i];
      if (ch === '*') { i++; continue; }
      if (ch === '.') { i++; out.push(['class', ident(), '']); continue; }
      if (ch === '#') { i++; out.push(['id', ident(), '']); continue; }
      if (ch === '[') { out.push(['attr', '', group('[', ']')]); continue; }
      if (ch === ':') {
        const el = compound[i + 1] === ':';
        i += el ? 2 : 1;
        const name = ident();
        const args = compound[i] === '(' ? group('(', ')') : '';
        out.push([el || ['before', 'after', 'first-line', 'first-letter'].includes(name) ? 'pseudo-el' : 'pseudo', name, args]);
        continue;
      }
      out.push(['tag', ident().toLowerCase(), '']);
    }
    return out;
  };
  const specificity = (sel: string): [number, number, number] => {
    const s: [number, number, number] = [0, 0, 0];
    for (const { compound } of complex(sel)) {
      for (const [kind, name, args] of simples(compound)) {
        if (kind === 'id') s[0]++;
        else if (kind === 'class' || kind === 'attr') s[1]++;
        else if (kind === 'tag' || kind === 'pseudo-el') s[2]++;
        else if (name === 'where') continue;
        else if (['is', 'not', 'has', 'matches'].includes(name)) {
          const max = splitTop(args, ',').map(specificity).sort((x, y) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2])[0] ?? [0, 0, 0];
          s[0] += max[0]; s[1] += max[1]; s[2] += max[2];
        } else s[1]++;
      }
    }
    return s;
  };
  const attrMatch = (el: Element, expr: string): boolean => {
    const m = /^\s*([\w-]+)\s*(?:([*^$~|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*(i)?\s*$/.exec(expr);
    if (!m) return false;
    const got = el.getAttribute(m[1] ?? '');
    if (!m[2]) return got !== null;
    if (got === null) return false;
    const want = m[3] ?? m[4] ?? m[5] ?? '';
    const [g, w] = m[6] ? [got.toLowerCase(), want.toLowerCase()] : [got, want];
    switch (m[2]) {
      case '=': return g === w;
      case '*=': return g.includes(w);
      case '^=': return g.startsWith(w);
      case '$=': return g.endsWith(w);
      case '~=': return g.split(/\s+/).includes(w);
      default: return g === w || g.startsWith(`${w}-`);
    }
  };
  const compoundMatch = (el: Element, compound: string): boolean => simples(compound).every(([kind, name, args]) => {
    if (kind === 'tag') return el.localName === name;
    if (kind === 'class') return el.classList.contains(name);
    if (kind === 'id') return el.id === name;
    if (kind === 'attr') return attrMatch(el, args);
    if (kind === 'pseudo-el') return false;
    if (['is', 'where', 'matches'].includes(name)) return splitTop(args, ',').some((a) => matches(el, a));
    if (name === 'not') return !splitTop(args, ',').some((a) => matches(el, a));
    if (name === 'has') return splitTop(args, ',').some((a) => { try { return el.querySelector(a) !== null; } catch { return false; } });
    if (name === 'last-child') return el.nextElementSibling === null;
    if (name === 'first-child') return el.previousElementSibling === null;
    if (name === 'root') return el === el.ownerDocument.documentElement;
    return false;
  });
  const matches = (el: Element, sel: string): boolean => {
    const parts = complex(sel);
    const at = (i: number, node: Element | null): boolean => {
      const part = parts[i];
      if (!node || !part || !compoundMatch(node, part.compound)) return false;
      if (i === 0) return true;
      if (part.comb === '>') return at(i - 1, node.parentElement);
      if (part.comb !== ' ') return false;
      for (let up = node.parentElement; up; up = up.parentElement) if (at(i - 1, up)) return true;
      return false;
    };
    return parts.length > 0 && at(parts.length - 1, el);
  };
  /** The winning author declaration of `prop` on `el`. */
  const resolveProp = (rules: Rule[], el: Element, prop: string, phone: boolean): string | undefined => {
    let best: { imp: boolean; spec: [number, number, number]; order: number; value: string } | undefined;
    for (const rule of rules) {
      if (rule.media.some((m) => !(phone && m === '(max-width: 640px)'))) continue;
      const decl = [...rule.decls].reverse().find((d) => d.prop === prop);
      if (!decl) continue;
      for (const sel of rule.selectors) {
        if (!matches(el, sel)) continue;
        const spec = specificity(sel);
        const cand = { imp: decl.important, spec, order: rule.order, value: decl.value };
        const wins = !best || (cand.imp !== best.imp ? cand.imp
          : (cand.spec[0] - best.spec[0] || cand.spec[1] - best.spec[1] || cand.spec[2] - best.spec[2] || cand.order - best.order) > 0);
        if (wins) best = cand;
      }
    }
    return best?.value;
  };

  type Row = { id: string; name: string; amount: string; state: string };
  const tableRows: Row[] = [{ id: '1', name: 'Kitchen', amount: '1,200', state: 'Open' }, { id: '2', name: 'Bath', amount: '800', state: 'Done' }];
  const columns: DataColumn<Row>[] = [
    { key: 'name', header: 'Room', rowHeader: true, render: (r) => r.name },
    { key: 'amount', header: 'Amount', align: 'right', render: (r) => r.amount },
    { key: 'state', header: 'State', align: 'center', sortValue: (r) => r.state, render: (r) => r.state },
  ];
  const mount = (app: boolean, props: { density?: 'compact'; stack?: boolean } = {}): HTMLElement => {
    document.body.innerHTML = '';
    if (app) document.body.appendChild(Object.assign(document.createElement('div'), { className: 'app-shell' }));
    return render(<DataTable caption="Rooms" rows={tableRows} rowKey={(r) => r.id} columns={columns} {...props} />).container;
  };
  const CELL_PROPS = ['padding', 'border-bottom', 'border-bottom-color', 'color', 'vertical-align', 'block-size', 'min-block-size', 'display', 'align-items', 'justify-content', 'gap', 'text-align'];

  it('aligns a right or centred column\'s header with its column, sortable or not', () => {
    const rules = ruleSet();
    for (const app of [false, true]) {
      const c = mount(app);
      const [room, amount, state] = Array.from(c.querySelectorAll('thead th'));
      expect(resolveProp(rules, amount!, 'text-align', false), `app=${app} right`).toBe('end');
      expect(resolveProp(rules, state!, 'text-align', false), `app=${app} centre`).toBe('center');
      expect(resolveProp(rules, room!, 'text-align', false), `app=${app} plain`).toBe('start');
      cleanup();
    }
  });

  it('known positive: the model reproduces the old bug when the weighted header rule is back', () => {
    const rules = ruleSet('.data-table thead th { text-align: start; }');
    // The old rule is read FIRST here, so it wins on weight alone, as it did.
    const c = mount(false);
    const amount = c.querySelectorAll('thead th')[1]!;
    expect(resolveProp(rules, amount, 'text-align', false)).toBe('start');
    expect(specificity('.data-table thead th')).toEqual([0, 1, 2]);
    expect(specificity(':where(.data-table thead th, .data-table tbody th)')).toEqual([0, 0, 0]);
    expect(specificity('.data-col--right')).toEqual([0, 1, 0]);
  });

  it('styles a row header like the body cells beside it, in both densities, stock and app', () => {
    const rules = ruleSet();
    for (const app of [false, true]) {
      for (const density of [undefined, 'compact'] as const) {
        const c = mount(app, density ? { density } : {});
        for (const tr of Array.from(c.querySelectorAll('tbody tr'))) {
          const th = tr.querySelector('th[scope="row"]')!;
          const td = tr.querySelector('td:not(.data-col--right):not(.data-col--center)') ?? tr.querySelector('td')!;
          expect(th, 'rowHeader renders th[scope=row]').toBeTruthy();
          for (const prop of ['padding', 'border-bottom', 'border-bottom-color', 'color', 'vertical-align', 'block-size']) {
            expect(resolveProp(rules, th, prop, false), `app=${app} ${density ?? 'default'} ${prop}`).toBe(resolveProp(rules, td, prop, false));
          }
          expect(resolveProp(rules, th, 'padding', false), 'the body padding reaches the row header').toBeDefined();
          expect(resolveProp(rules, th, 'text-align', false)).toBe('start');
          expect(resolveProp(rules, th, 'font-weight', false)).toBe(app ? 'var(--app-weight-label)' : 'var(--weight-emphasis)');
        }
        cleanup();
      }
    }
  });

  it('styles a row header like the body cells in the stacked phone layout', () => {
    const rules = ruleSet();
    for (const app of [false, true]) {
      const c = mount(app, { stack: true });
      const tr = c.querySelector('tbody tr')!;
      const th = tr.querySelector('th[scope="row"]')!;
      const td = tr.querySelector('td')!;
      for (const prop of CELL_PROPS.filter((p) => p !== 'text-align')) {
        expect(resolveProp(rules, th, prop, true), `app=${app} phone ${prop}`).toBe(resolveProp(rules, td, prop, true));
      }
      expect(resolveProp(rules, th, 'display', true)).toBe('flex');
      const label = th.querySelector('.data-stack-label')!;
      expect(resolveProp(rules, label, 'display', true), 'the row header shows its column label').toBe('inline');
      expect(resolveProp(rules, label, 'font-size', true)).toBe(resolveProp(rules, td.querySelector('.data-stack-label')!, 'font-size', true));
      cleanup();
    }
  });

  it('known positive: a column heading inside the body is not a row header', () => {
    const rules = ruleSet();
    document.body.innerHTML = '<div class="app-shell"></div><table class="data-table"><tbody><tr><th scope="col">Group</th><td>x</td></tr></tbody></table>';
    const th = document.querySelector('th')!;
    const td = document.querySelector('td')!;
    expect(resolveProp(rules, td, 'block-size', false)).toBeDefined();
    expect(resolveProp(rules, th, 'block-size', false)).toBeUndefined();
  });

  it('lets fields fill a cell at a reading width, and leaves checkboxes and radios their size', () => {
    const rules = ruleSet('.x-narrow { inline-size: 5rem; }');
    for (const app of [false, true]) {
      document.body.innerHTML = `${app ? '<div class="app-shell"></div>' : ''}<table class="data-table"><tbody><tr>`
        + '<th scope="row"><input type="text" aria-label="a"></th>'
        + '<td><select aria-label="b"></select><textarea aria-label="c"></textarea><input aria-label="d"></td>'
        + '<td><input type="checkbox" aria-label="e"><input type="radio" aria-label="f"><input type="text" class="x-narrow" aria-label="g"></td>'
        + '</tr></tbody></table><input type="text" aria-label="outside">';
      const get = (label: string): Element => document.querySelector(`[aria-label="${label}"]`)!;
      for (const l of ['a', 'b', 'c', 'd']) {
        expect(resolveProp(rules, get(l), 'inline-size', false), `app=${app} ${l}`).toBe('100%');
        expect(resolveProp(rules, get(l), 'min-inline-size', false), `app=${app} ${l}`).toBe('12ch');
      }
      // The selection layer's M3 sizes (checkbox 18px, radio 20px) stand; stock leaves them to the browser.
      for (const [l, size] of [['e', '18px'], ['f', '20px']] as const) {
        expect(resolveProp(rules, get(l), 'min-inline-size', false), `app=${app} ${l}`).not.toBe('12ch');
        expect(resolveProp(rules, get(l), 'inline-size', false), `app=${app} ${l}`).toBe(app ? size : undefined);
      }
      // Zero weight: a class on the field beats the cell rule even when it comes first.
      expect(resolveProp(rules, get('g'), 'inline-size', false)).toBe('5rem');
      // Known positive: the same field outside a table is not matched.
      expect(resolveProp(rules, get('outside'), 'min-inline-size', false)).toBeUndefined();
    }
  });
});
