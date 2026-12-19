import { describe, expect, it } from 'vitest';
import { filmColorScheme } from '../filmColorScheme.js';

const root = (classes: string[], theme?: string) => ({
  classList: { contains: (t: string) => classes.includes(t) },
  dataset: theme === undefined ? {} : { theme },
});
const os = (dark: boolean) => () => dark;

describe('filmColorScheme (ADR 1208 D2: the scheme a scene renderer draws for)', () => {
  it('follows the app theme switch, which sets classes on <html>', () => {
    expect(filmColorScheme(root(['theme-dark']), os(false))).toBe('dark');
    expect(filmColorScheme(root(['theme-light']), os(true))).toBe('light');
  });
  it('falls back to the system preference when the switch is on System', () => {
    expect(filmColorScheme(root([]), os(true))).toBe('dark');
    expect(filmColorScheme(root([]), os(false))).toBe('light');
  });
  it('still honours data-theme for embedders that set it', () => {
    expect(filmColorScheme(root([], 'dark'), os(false))).toBe('dark');
    expect(filmColorScheme(root([], 'light'), os(true))).toBe('light');
  });
});
