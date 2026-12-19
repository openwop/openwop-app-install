import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import { compileFilmPerformance, type FilmPerformance } from '../../../../contracts/filmPerformance.js';
import { serveFontsLocally } from './localFonts.js';
import type { FilmSpec } from '../../../../contracts/films.js';
/** Real UI capture/save/reload and paused seek; the same fixture runs for both source owners. */
export async function exerciseFilmRehearsal(page: Page, request: APIRequestContext, endpoint: string, film: FilmSpec, checkDraftNavigation?: () => Promise<void>): Promise<void> {
  await page.getByRole('button', { name: 'Rehearse and replay', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start timing rehearsal' })).toBeEnabled();
  await page.getByRole('button', { name: 'Start timing rehearsal' }).click();
  await expect(page.getByText('Capturing cue timings only.')).toBeVisible();
  await page.waitForTimeout(200); // An authored hold is part of the recorded performance.
  await checkDraftNavigation?.();
  await page.getByRole('button', { name: 'Next cue', exact: true }).click();
  const body = page.locator('.film-stage').first().locator('.film-element--body');
  await expect(body).toHaveCSS('opacity', '1');
  await page.waitForTimeout(100);
  await page.getByRole('button', { name: 'Stop and review timing' }).click();
  await page.getByRole('button', { name: 'Preview timing', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Replay paused' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play replay', exact: true })).toBeEnabled();
  await expect(body).toHaveCSS('opacity', '0');
  await page.getByLabel('Take name', { exact: true }).fill('Browser rehearsal');
  const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/performances?revision='));
  await page.getByRole('button', { name: 'Save new take' }).click();
  const saved = await response; expect([200, 201]).toContain(saved.status());
  const take = await saved.json() as { id: string; performance: FilmPerformance };
  expect(JSON.stringify(take)).not.toContain('PRIVATE');
  await expect(page.getByText('Private timing take saved. Previous takes are unchanged.')).toBeVisible();
  await page.getByRole('button', { name: 'Play replay' }).click();
  await expect(body).toHaveCSS('opacity', '1');
  await expect(page.getByRole('button', { name: 'Play replay' })).toBeVisible();
  const slider = page.getByRole('slider', { name: 'Seek timing replay' });
  const bounds = await slider.boundingBox(); expect(bounds).not.toBeNull();
  await slider.click({ position: { x: bounds!.width * .55, y: bounds!.height / 2 } });
  const atMs = Number(await slider.inputValue());
  const expected = compileFilmPerformance(film, take.performance)(atMs);
  await expect.poll(async () => Number(await body.evaluate(el => getComputedStyle(el).opacity))).toBeCloseTo(expected.step === 0 ? 0 : expected.progress, 2);
  await expect(page.getByRole('button', { name: 'Play replay' })).toBeVisible();
  await page.waitForTimeout(150); expect(Number(await slider.inputValue())).toBe(atMs);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Rehearse and replay' })).toBeVisible();
  await page.getByRole('button', { name: 'Rehearse and replay' }).click();
  await page.getByRole('combobox', { name: 'Your saved timing takes', exact: true }).selectOption(take.id);
  await expect(page.getByRole('slider', { name: 'Seek timing replay' })).toHaveValue('0');
  await expect(page.locator('.film-stage').first().locator('.film-element--body')).toHaveCSS('opacity', '0');
  expect((await request.get(endpoint)).status()).toBe(200);
  await exerciseApprovedPlayback(page, request, endpoint);
}

/** Explicit review produces a separately reloadable audience-safe playback. */
export async function exerciseApprovedPlayback(page: Page, request: APIRequestContext, endpoint: string): Promise<void> {
  const approval = page.getByRole('button', { name: 'Approve automatic playback', exact: true });
  await expect(approval).toBeDisabled();
  await page.getByRole('checkbox', { name: 'I reviewed the visual sequence, holds, jumps and blanking for this saved film.' }).check();
  const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/performances/playbacks?'));
  await approval.click(); const saved = await response; expect([200, 201]).toContain(saved.status());
  const link = page.getByRole('link', { name: 'Open automatic playback', exact: true }); await expect(link).toBeVisible();
  const approved = await saved.json() as { id: string };
  const u = new URL(endpoint, page.url()); u.pathname += '/playbacks/' + encodeURIComponent(approved.id);
  const projection = await request.get(u.href); expect(projection.status()).toBe(200);
  const body = await projection.json() as Record<string, unknown>;
  expect(JSON.stringify(body)).not.toContain('PRIVATE'); expect(body).not.toHaveProperty('takeId'); expect(body).not.toHaveProperty('approvedBy');
  const auto = await page.context().newPage();
  try {
    await serveFontsLocally(auto);
    await auto.goto(new URL((await link.getAttribute('href'))!, page.url()).href);
    const play = auto.getByRole('button', { name: 'Play film', exact: true }); await expect(play).toBeEnabled();
    expect(await auto.getByRole('slider', { name: 'Seek automatic playback' }).inputValue()).toBe('0');
    await expect(auto.getByText('Private speaker notes')).toHaveCount(0); await expect(auto.getByRole('button', { name: 'Rehearse and replay' })).toHaveCount(0);
    await play.click(); await expect(auto.getByTestId('film-stage').getByTestId('film-element-body')).toHaveCSS('opacity', '1');
    await expect(play).toBeVisible(); await auto.getByRole('button', { name: 'Restart', exact: true }).click();
    expect(await auto.getByRole('slider').inputValue()).toBe('0');
    await auto.reload(); await expect(auto.getByRole('button', { name: 'Play film', exact: true })).toBeEnabled();
    await auto.setViewportSize({ width: 844, height: 390 });
    await auto.getByRole('button', { name: 'Full screen', exact: true }).click();
    if (await auto.evaluate(() => document.fullscreenEnabled)) {
      await expect.poll(() => auto.evaluate(() => !!document.fullscreenElement)).toBe(true);
      const stage = await auto.getByTestId('film-stage').boundingBox();
      const controls = await auto.getByRole('button', { name: 'Play film', exact: true }).boundingBox();
      const viewport = await auto.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      expect(stage).not.toBeNull(); expect(controls).not.toBeNull();
      expect(stage!.y + stage!.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(stage!.x + stage!.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(stage!.width / stage!.height).toBeCloseTo(16 / 9, 1);
      expect(controls!.y + controls!.height).toBeLessThanOrEqual(viewport.height + 1);
      await auto.screenshot({ path: test.info().outputPath('approved-playback-fullscreen-landscape.png'), fullPage: true });
      await auto.evaluate(() => document.exitFullscreen());
    } else {
      await expect(auto.getByText('Full screen is unavailable. Use your browser’s full-screen control.')).toBeVisible();
    }
    await auto.setViewportSize({ width: 1280, height: 864 });
    await auto.screenshot({ path: test.info().outputPath('approved-playback-desktop.png'), fullPage: true });
    await auto.setViewportSize({ width: 320, height: 844 });
    expect(await auto.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await auto.screenshot({ path: test.info().outputPath('approved-playback-mobile.png'), fullPage: true });
  } finally { await auto.close(); }
}
