import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { blankFilm } from '../../../../../contracts/films.js';
import { filmTimingHash, performanceEvent } from '../../../../../contracts/filmPerformance.js';
import { FilmPresenter } from './FilmPresenter.js';
import { FilmPlayback } from './FilmPlayback.js';
const endpoint = '/api/host/openwop-app/films/orgs/o/canvases/c/performances?revision=7';
const takeId = 'film-take:' + 'a'.repeat(64), playbackId = 'film-playback:' + 'b'.repeat(64);
beforeEach(() => { vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextEncoder', TextEncoder); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function fixture() {
  const film = blankFilm('Approved story');
  const performance = { version: 1 as const, filmHash: await filmTimingHash(film), durationMs: 3000, events: [performanceEvent(film, { step: 0, progress: 1, blank: false }, 0), performanceEvent(film, { step: 1, progress: 0, blank: false }, 1500)] };
  return { film, performance };
}
it('requires a saved selected take and explicit review; a lost approval response retries the identical intent', async () => {
  const { film, performance } = await fixture(); film.scenes[0]!.notes = 'PRIVATE-PLAYBACK-NOTES';
  const posts: unknown[] = []; let fail = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as unknown; posts.push(body);
      if (fail) { fail = false; return Response.json({}, { status: 503 }); }
      return Response.json({ id: playbackId });
    }
    if (String(url).includes(encodeURIComponent(takeId))) return Response.json({ id: takeId, name: 'Private take', performance });
    return Response.json({ takes: [{ id: takeId, name: 'Private take', durationMs: 3000 }], next: null, canSave: true });
  });
  render(<FilmPresenter film={film} source="canvas:c:7" performanceEndpoint={endpoint} playbackHref={id => '/films/c/playback/' + id} />);
  expect(screen.queryByRole('button', { name: 'Approve automatic playback' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Rehearse and replay' }));
  await waitFor(() => expect(screen.getByRole('combobox').hasAttribute('disabled')).toBe(false));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: takeId } });
  const approve = await screen.findByRole('button', { name: 'Approve automatic playback' });
  expect(approve.hasAttribute('disabled')).toBe(true);
  const review = screen.getByRole('checkbox'); await waitFor(() => expect(review.hasAttribute('disabled')).toBe(false));
  fireEvent.click(review); fireEvent.click(approve);
  await screen.findByText(/Approval could not be saved/);
  await waitFor(() => expect(approve.hasAttribute('disabled')).toBe(false)); fireEvent.click(approve);
  const link = await screen.findByRole('link', { name: 'Open automatic playback' }); expect(link.getAttribute('href')).toContain(playbackId);
  expect(posts).toHaveLength(2); expect(posts[1]).toEqual(posts[0]);
  expect(Object.keys(posts[0] as object).sort()).toEqual(['requestId', 'reviewHash', 'reviewed', 'takeId']);
  expect(JSON.stringify(posts)).not.toContain('PRIVATE-PLAYBACK-NOTES');
});
it('loads only the approved projection, starts paused and offers seek/restart/fullscreen recovery without presenter notes', async () => {
  const { film, performance } = await fixture();
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: playbackId, revision: '7', createdAt: '2026-11-25T00:00:00Z', film, performance,
    appearance: { paper: '#ffffff', ink: '#111111', accent: '#de0026', fontStack: 'Georgia, serif' }, assetUrls: {}, missingMedia: 1 }));
  render(<FilmPlayback endpoint={endpoint.replace('/performances?', '/performances/playbacks/' + playbackId + '?')} />);
  const play = await screen.findByRole('button', { name: 'Play film' }); await waitFor(() => expect(play.hasAttribute('disabled')).toBe(false));
  const slider = screen.getByRole('slider', { name: 'Seek automatic playback' }); expect((slider as HTMLInputElement).value).toBe('0');
  expect(screen.queryByText('Private speaker notes')).toBeNull(); expect(screen.queryByText('Rehearse and replay')).toBeNull();
  expect(screen.getByText(/1 images are unavailable/)).toBeTruthy();
  fireEvent.change(slider, { target: { value: 2500 } }); expect((slider as HTMLInputElement).value).toBe('2500');
  fireEvent.keyDown(slider, { key: 'ArrowRight' }); expect((slider as HTMLInputElement).value).toBe('3000');
  fireEvent.keyDown(slider, { key: 'ArrowLeft' }); expect((slider as HTMLInputElement).value).toBe('2000');
  expect(screen.getByRole('button', { name: 'Play film' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Restart' })); expect((slider as HTMLInputElement).value).toBe('0');
  fireEvent.click(screen.getByRole('button', { name: 'Full screen' })); expect(screen.getByText(/Full screen is unavailable/)).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1); expect(fetch.mock.calls[0]![1]?.method).toBeUndefined();
});
it('refuses a response containing speaker notes or incompatible timing instead of rendering it', async () => {
  const { film, performance } = await fixture(); film.scenes[0]!.notes = 'PRIVATE-CORRUPTED-SNAPSHOT';
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: playbackId, revision: '7', createdAt: '2026-11-25T00:00:00Z', film, performance, appearance: null, assetUrls: {}, missingMedia: 0 }));
  render(<FilmPlayback endpoint={endpoint.replace('/performances?', '/performances/playbacks/' + playbackId + '?')} />);
  expect(await screen.findByRole('alert')).toBeTruthy(); expect(screen.queryByText('PRIVATE-CORRUPTED-SNAPSHOT')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Play film' })).toBeNull();
});
