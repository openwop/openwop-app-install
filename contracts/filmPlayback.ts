/** Host-local reviewed playback. Approval copies a private take; it never publishes it. */
import { audienceFilm, validateFilm, type FilmSpec } from './films.js';
import { filmTimingHash, validateFilmPerformance, type FilmPerformance } from './filmPerformance.js';

export interface FilmAppearance { paper: string; ink: string; accent: string; fontStack: string }
export interface FilmPlayback {
  id: string; revision: string; createdAt: string;
  film: FilmSpec; performance: FilmPerformance; appearance: FilmAppearance | null;
  assetUrls: Record<string, string>; missingMedia: number;
}
export function validFilmAppearance(value: unknown): value is FilmAppearance | null {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  return Object.keys(a).sort().join(',') === 'accent,fontStack,ink,paper' &&
    [a.paper, a.ink, a.accent].every(v => typeof v === 'string' && /^#[a-fA-F0-9]{6}$/.test(v)) &&
    typeof a.fontStack === 'string' && a.fontStack.length > 0 && a.fontStack.length <= 200 &&
    a.fontStack.split(',').every(f => /^(?:[a-zA-Z0-9 _.-]+|"[a-zA-Z0-9 _.-]+"|'[a-zA-Z0-9 _.-]+')$/.test(f.trim()));
}
/** The review identity includes appearance, while the existing timing identity stays compatible. */
export async function filmPlaybackHash(film: FilmSpec, appearance: FilmAppearance | null): Promise<string> {
  if (!validFilmAppearance(appearance)) throw new Error('Invalid film appearance');
  const visual = await filmTimingHash(film);
  const data = JSON.stringify([visual, appearance ? [appearance.paper, appearance.ink, appearance.accent, appearance.fontStack] : null]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}
export async function validFilmPlayback(value: FilmPlayback): Promise<boolean> {
  return !!value && Object.keys(value).sort().join(',') === 'appearance,assetUrls,createdAt,film,id,missingMedia,performance,revision' && typeof value.id === 'string' && /^film-playback:[a-f0-9]{64}$/.test(value.id) &&
    typeof value.revision === 'string' && value.revision.length > 0 && value.revision.length <= 200 &&
    typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.missingMedia === 'number' && Number.isInteger(value.missingMedia) && value.missingMedia >= 0 &&
    !!value.assetUrls && typeof value.assetUrls === 'object' && !Array.isArray(value.assetUrls) &&
    Object.entries(value.assetUrls).length <= 100 && Object.entries(value.assetUrls).every(([id, url]) =>
      value.film?.scenes?.some(scene => scene.elements?.some(e => e.kind === 'image' && e.assetId === id)) &&
      typeof url === 'string' && url.length <= 4096 && /^(?:https?:\/\/|\/(?!\/))/.test(url)) &&
    !validateFilm(value.film).length && validFilmAppearance(value.appearance) &&
    JSON.stringify(audienceFilm(value.film)) === JSON.stringify(value.film) &&
    !validateFilmPerformance(value.film, value.performance, await filmTimingHash(value.film)).length;
}
