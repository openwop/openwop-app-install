import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { blankFilm, type FilmSpec } from '../../../../../contracts/films.js';
import { FilmStage } from './FilmStage.js';
import { FilmPresenter } from './FilmPresenter.js';
import { filmReadIssues } from './filmValidation.js';

/** ADR 1208 P1: a `'scene'` element in the browser before any renderer can draw it. */
function sceneFilm(params: Record<string, unknown> = { rungs: 3 }): FilmSpec {
  const film = blankFilm('Story');
  film.scenes[0]!.elements.push({ id: 'ladder', kind: 'scene', renderer: 'decktalk.compounding-ladder@1', params, alt: 'A ladder of three rungs', width: 0.3, height: 0.5, initial: { x: 0.6, y: 0.3, opacity: 1, scale: 1 } });
  return film;
}
afterEach(cleanup);

describe('ADR 1208 P1: scene elements on the stage', () => {
  it('reads a film whose renderer the install lacks, and still refuses oversize params', () => {
    expect(filmReadIssues(sceneFilm())).toEqual([]);
    expect(filmReadIssues(sceneFilm({ pad: 'x'.repeat(9000) })).map(i => i.message)).toEqual(['Scene params exceed their size limit.']);
  });

  it('shows the alt text in the box and names it in the stage label, never the params', () => {
    const { container } = render(<FilmStage film={sceneFilm({ rungs: 3, secret: 'PARAMS-CANARY' })} position={{ step: 0, progress: 1, blank: false }} />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Story. A ladder of three rungs');
    expect(container.textContent).toContain('A ladder of three rungs');
    expect(container.innerHTML).not.toContain('PARAMS-CANARY');
  });

  it('the presenter presents such a film instead of refusing it', () => {
    render(<FilmPresenter film={sceneFilm()} source="canvas:1:1" />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByRole('img')[0]!.getAttribute('aria-label')).toContain('A ladder of three rungs');
  });
});
