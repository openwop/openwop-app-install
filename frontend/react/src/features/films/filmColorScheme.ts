/**
 * The colour scheme a film scene renderer is told it is drawing on (ADR 1208 D2,
 * `FilmSceneEnv.colorScheme`). The stage's ground is `--paper`, which follows the
 * app theme, so this must follow the app theme too.
 *
 * The app's theme switch (ui/ThemeToggle, and the inline script in index.html)
 * sets `theme-dark` / `theme-light` CLASSES on <html>; with neither, the system
 * preference decides. This used to read `data-theme`, which nothing in the app
 * sets, so a user who picked Dark got `light` and scenes drew dark ink on a black
 * stage (found by DeckTalk's browser pass, 2026-12-10). `data-theme` is still
 * honoured for any embedder that sets it.
 */
export function filmColorScheme(
  root: { classList: { contains(token: string): boolean }; dataset: { theme?: string } },
  prefersDark: () => boolean,
): 'light' | 'dark' {
  if (root.classList.contains('theme-dark') || root.dataset.theme === 'dark') return 'dark';
  if (root.classList.contains('theme-light') || root.dataset.theme === 'light') return 'light';
  return prefersDark() ? 'dark' : 'light';
}
