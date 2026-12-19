import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { FilmReleaseFrame } from '../FilmReleaseFrame.js';

/** ADR 1208 P5 (D3a condition): a release preview never runs in the app's origin. */
afterEach(cleanup);
describe('ADR 1208 P5: release preview frame', () => {
  it('frames a Media URL sandboxed with scripts but no same-origin access', () => {
    const { container } = render(<FilmReleaseFrame src="/media/assets/abc/film.html" title="Release preview" />);
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.getAttribute('src')).toBe(`${window.location.origin}/media/assets/abc/film.html`);
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  });
  it('renders nothing for a URL that would run in the app origin or inline', () => {
    for (const src of ['data:text/html,<script>1</script>', 'javascript:alert(1)', 'blob:https://app/1', 'about:srcdoc']) {
      const { container, unmount } = render(<FilmReleaseFrame src={src} title="x" />);
      expect(container.querySelector('iframe'), src).toBeNull();
      unmount();
    }
  });
  it('no films code builds a srcdoc or same-origin frame', () => {
    const roots = [join(__dirname, '..'), join(__dirname, '..', '..', 'features', 'films')];
    const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : []; });
    const files = roots.flatMap(root => walk(root));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/\bsrcDoc\s*=|\bsrcdoc\s*=|sandbox=[{"'`][^}\n]*allow-same-origin/);
  });
});
