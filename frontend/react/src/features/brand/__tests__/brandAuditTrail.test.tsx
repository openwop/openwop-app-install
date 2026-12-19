/**
 * unique-kill: frontend/react/src/features/brand/BrandAuditTrail.tsx — the change history showing a raw user id or raw JSON again, or hiding entries past the first twenty with no way to reach them.
 *
 * Campaign Studio BRD-12 (part) — the brand change history, readable.
 *  - a phrase list says what was added and removed, not two JSON arrays;
 *  - a nested value names its key and shows from and to;
 *  - a list of rules shows its counts;
 *  - the actor is a member's name; an erased or unknown account is said to be
 *    that, and no id reaches the screen;
 *  - twenty entries show, and a button reveals the next twenty.
 *
 * Sabotage (each run, each red): added and removed swapped; the member name
 * lookup returning the actor id; a missing member list read as "left the client"; the page size raised past the row count; the
 * "show more" button removed; nested objects printed as one JSON value.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BrandAuditTrail, describeChange } from '../BrandAuditTrail.js';
import type { BrandAuditRow } from '../brandClient.js';
import '../../../i18n/index.js';

const row = (n: number, over: Partial<BrandAuditRow> = {}): BrandAuditRow => ({
  auditId: `a${n}`, actor: 'user:ana', changedAt: `2026-08-${String((n % 28) + 1).padStart(2, '0')}T00:00:00Z`,
  changes: [{ field: 'name', from: `Old ${n}`, to: `New ${n}` }], ...over,
});
const NAMES = new Map([['user:ana', 'Ana Ruiz']]);

describe('describeChange', () => {
  it('says what a phrase list gained and lost', () => {
    expect(describeChange({ bannedPhrases: ['cheap', 'free'] }, { bannedPhrases: ['free', 'magic'] })).toEqual([
      { kind: 'list', path: ['bannedPhrases'], added: ['magic'], removed: ['cheap'] },
    ]);
  });
  it('names the nested key that changed, and only that key', () => {
    expect(describeChange({ lockLevel: 'partial', allowedEditors: ['u1'] }, { lockLevel: 'full', allowedEditors: ['u1'] })).toEqual([
      { kind: 'value', path: ['lockLevel'], from: '"partial"', to: '"full"' },
    ]);
  });
  it('shows a value that was not set before as nothing, not as "undefined"', () => {
    expect(describeChange(undefined, 'brand-2')).toEqual([{ kind: 'value', path: [], from: null, to: '"brand-2"' }]);
    expect(describeChange('brand-2', undefined)).toEqual([{ kind: 'value', path: [], from: '"brand-2"', to: null }]);
  });
  it('gives the counts for a list of rules', () => {
    expect(describeChange([{ channel: 'email_sequence' }], [{ channel: 'email_sequence' }, { channel: 'ad_variants' }])).toEqual([
      { kind: 'count', path: [], from: 1, to: 2 },
    ]);
  });
  it('reports nothing for an unchanged value', () => {
    expect(describeChange({ a: 1 }, { a: 1 })).toEqual([]);
  });
});

describe('BrandAuditTrail', () => {
  it('shows the member\'s name and the change in words, with no user id', () => {
    const rows = [row(1, { changes: [
      { field: 'keyPhrases', from: { bannedPhrases: ['cheap'] }, to: { bannedPhrases: ['cheap', 'magic'] } },
      { field: 'governance', from: { lockLevel: 'partial' }, to: { lockLevel: 'full' } },
      { field: 'parentBrandId', from: undefined, to: 'brand-2' },
    ] })];
    const { container } = render(<BrandAuditTrail rows={rows} memberNames={NAMES} />);
    expect(screen.getByText('Ana Ruiz')).toBeTruthy();
    const text = container.textContent ?? '';
    expect(text).not.toContain('user:ana');
    expect(text).toContain('Key phrases (banned phrases): added "magic"');
    expect(text).not.toContain('removed');
    expect(text).toContain('Governance (lock level): "partial" → "full"');
    expect(text).toContain('Parent brand: not set → "brand-2"');
    expect(text).not.toContain('{"');
  });

  it('says an erased or unknown account is that, and never prints its id', () => {
    const rows = [row(1, { actor: 'user:[erased]' }), row(2, { actor: 'user:gone-77' })];
    const { container } = render(<BrandAuditTrail rows={rows} memberNames={NAMES} />);
    expect(screen.getByText('A deleted account')).toBeTruthy();
    expect(screen.getByText('Someone no longer in this client')).toBeTruthy();
    expect(container.textContent).not.toContain('gone-77');
    expect(container.textContent).not.toContain('[erased]');
  });

  it('says the name is unavailable when the member list could not be read, never that the person left', () => {
    const { container } = render(<BrandAuditTrail rows={[row(1), row(2, { actor: 'user:[erased]' })]} memberNames={null} />);
    expect(screen.getByText('Name unavailable')).toBeTruthy();
    expect(screen.getByText('A deleted account')).toBeTruthy();
    expect(container.textContent).not.toContain('no longer in this client');
    expect(container.textContent).not.toContain('user:ana');
  });

  it('shows twenty entries, then the next twenty on request, then no button', () => {
    const rows = Array.from({ length: 45 }, (_, i) => row(i));
    render(<BrandAuditTrail rows={rows} memberNames={NAMES} />);
    expect(screen.getAllByTestId('brand-audit-row')).toHaveLength(20);
    fireEvent.click(screen.getByRole('button', { name: 'Show 20 more' }));
    expect(screen.getAllByTestId('brand-audit-row')).toHaveLength(40);
    fireEvent.click(screen.getByRole('button', { name: 'Show 5 more' }));
    expect(screen.getAllByTestId('brand-audit-row')).toHaveLength(45);
    expect(screen.queryByRole('button', { name: /more/ })).toBeNull();
  });

  it('shows no button when everything fits', () => {
    render(<BrandAuditTrail rows={[row(1), row(2)]} memberNames={NAMES} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
