/**
 * CS-012 (CasaVoga QA, 2026-12-11): after "Set up your own business", the
 * Performance and Intelligence pickers listed "CasaVoga" twice, the workspace
 * root and the house client (ADR 1144 names it after the workspace).
 */
import { describe, it, expect } from 'vitest';
import { orgPickerLabels } from '../orgLabels.js';

const whole = (name: string): string => `${name} (whole workspace)`;
const ROOT = { orgId: 'ws:1', tenantId: 'ws:1', name: 'CasaVoga' };
const HOUSE = { orgId: 'org-h', tenantId: 'ws:1', name: 'CasaVoga' };
const CLIENT = { orgId: 'org-c', tenantId: 'ws:1', name: 'CasaVoga Marketing' };

describe('orgPickerLabels', () => {
  it('qualifies the root when the house client shares its name', () => {
    const l = orgPickerLabels([ROOT, HOUSE, CLIENT], whole);
    expect(l.get('ws:1')).toBe('CasaVoga (whole workspace)');
    expect(l.get('org-h')).toBe('CasaVoga');
    expect(l.get('org-c')).toBe('CasaVoga Marketing');
    expect(new Set(l.values()).size).toBe(3);
  });

  it('leaves every name as it is when nothing collides', () => {
    const l = orgPickerLabels([ROOT, CLIENT], whole);
    expect(l.get('ws:1')).toBe('CasaVoga');
    expect(l.get('org-c')).toBe('CasaVoga Marketing');
  });

  it('does not treat an org without tenantId as the root', () => {
    const l = orgPickerLabels([{ orgId: 'a', name: 'X' }, { orgId: 'b', name: 'X' }], whole);
    expect(l.get('a')).toBe('X');
    expect(l.get('b')).toBe('X');
  });
});
