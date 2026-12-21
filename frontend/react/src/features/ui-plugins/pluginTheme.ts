/**
 * The app's light/dark mode, as RFC 0117's core `host.themeChanged` event carries it
 * to a sandboxed plugin: `{ theme: 'light' | 'dark' }` and nothing else (ADR 1267).
 *
 * The event is advisory and its payload is the one RFC 0117 §3 documents. Brand
 * colours and shape do NOT ride on it: a token map on a core event would define its
 * payload for every host and plugin, which is a wire change and needs an RFC. A
 * plugin that ignores the event falls back to `prefers-color-scheme`.
 *
 * Brand colours and shape go in a second, host-namespaced event,
 * `x-openwop-app.themeTokens` (RFC 0117: "A host MAY extend the vocabulary with
 * host-namespaced methods (`x-<host>.*`); plugins MUST treat unknown host extensions
 * as absent"). It is non-normative and openwop-app only (ADR 1267 §Pack screens):
 * a fixed list of Material 3 role names, each resolved from the app's own tokens, so
 * every adopter's brand.css reaches pack screens with nothing extra to configure. A
 * plugin on another host never gets it and keeps its neutral defaults.
 *
 * The theme switch (ui/ThemeToggle and the inline script in index.html) sets the
 * `theme-dark` / `theme-light` class on <html>; with neither, the system preference
 * decides. `data-theme` is honoured for an embedder that sets it.
 */
import { useEffect, useState } from 'react';

export type PluginColorScheme = 'light' | 'dark';

export const UI_PLUGIN_PROTOCOL = 'ui-plugin/1';

export function resolveColorScheme(
  root: { classList: { contains(token: string): boolean }; dataset: { theme?: string } },
  prefersDark: () => boolean,
): PluginColorScheme {
  if (root.classList.contains('theme-dark') || root.dataset.theme === 'dark') return 'dark';
  if (root.classList.contains('theme-light') || root.dataset.theme === 'light') return 'light';
  return prefersDark() ? 'dark' : 'light';
}

/** The `host.themeChanged` envelope exactly as RFC 0117 §3 shows it. */
export function themeChangedEvent(theme: PluginColorScheme): {
  openwop: typeof UI_PLUGIN_PROTOCOL; type: 'event'; event: 'host.themeChanged'; data: { theme: PluginColorScheme };
} {
  return { openwop: UI_PLUGIN_PROTOCOL, type: 'event', event: 'host.themeChanged', data: { theme } };
}

const DARK_QUERY = '(prefers-color-scheme: dark)';

function currentScheme(): PluginColorScheme {
  if (typeof document === 'undefined') return 'light';
  return resolveColorScheme(document.documentElement, () => window.matchMedia?.(DARK_QUERY).matches ?? false);
}

/** The app's resolved colour scheme, updated when the theme class on <html> or the
 *  system preference changes. */
export function useAppColorScheme(): PluginColorScheme {
  const [scheme, setScheme] = useState<PluginColorScheme>(currentScheme);
  useEffect(() => {
    const update = (): void => setScheme(currentScheme());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    const mq = window.matchMedia?.(DARK_QUERY);
    mq?.addEventListener?.('change', update);
    update();
    return () => { observer.disconnect(); mq?.removeEventListener?.('change', update); };
  }, []);
  return scheme;
}

/** The host-namespaced event that carries brand colour roles and shape (ADR 1267). */
export const THEME_TOKENS_EVENT = 'x-openwop-app.themeTokens';

/**
 * The fixed list of roles a plugin may receive, and the app token each is read from.
 * Colour roles are resolved to a concrete colour; shape roles are lengths. Nothing
 * outside this list is ever sent.
 */
export const THEME_TOKEN_ROLES = {
  colors: {
    'primary': '--clay-strong',
    // --clay-strong is the accent fill "deep enough for white text in BOTH themes"
    // (tokens.css); --color-on-scrim is the app's always-light text token.
    'on-primary': '--color-on-scrim',
    'primary-container': '--app-container',
    'on-primary-container': '--app-on-container',
    'secondary-container': '--app-container-2',
    'on-secondary-container': '--app-on-container-2',
    'surface': '--paper',
    'on-surface': '--ink',
    'on-surface-variant': '--ink-2',
    'surface-low': '--app-surface-low',
    'surface-container': '--app-surface-container',
    'surface-high': '--app-surface-high',
    'outline': '--app-field-outline',
    'outline-variant': '--app-outline-variant',
    'hover': '--app-state-hover',
  },
  shapes: {
    'shape-sm': '--app-shape-sm',
    'shape-md': '--app-shape-md',
    'shape-full': '--app-shape-full',
  },
} as const;

export type ThemeTokens = Record<string, string>;

/** A resolved colour: a CSS colour function or hex, nothing that loads or nests. */
const COLOR_VALUE = /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|oklab|oklch|lab|lch|color)\([a-z0-9.,%\s/+-]{1,120}\))$/i;
/** A plain length such as 8px, 0.5rem or 999px. */
const LENGTH_VALUE = /^\d{1,4}(\.\d{1,3})?(px|rem|em)$/;

export function isSafeColor(v: string): boolean { return COLOR_VALUE.test(v.trim()); }
export function isSafeLength(v: string): boolean { return LENGTH_VALUE.test(v.trim()); }

/**
 * Reads the roles from the live document. Colours go through a hidden probe's
 * computed `color`, so a `color-mix()` or relative colour arrives as one concrete
 * value. A role whose value fails the filter is left out, and the plugin keeps its
 * own default for it.
 */
export function readThemeTokens(doc: Document = document): ThemeTokens {
  const out: ThemeTokens = {};
  const view = doc.defaultView;
  if (!view || !doc.body) return out;
  const probe = doc.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden';
  doc.body.appendChild(probe);
  try {
    for (const [role, token] of Object.entries(THEME_TOKEN_ROLES.colors)) {
      if (!view.getComputedStyle(doc.documentElement).getPropertyValue(token).trim()) continue;
      probe.style.color = '';
      probe.style.color = `var(${token})`;
      const v = view.getComputedStyle(probe).color.trim();
      if (isSafeColor(v)) out[role] = v;
    }
    const rootStyle = view.getComputedStyle(doc.documentElement);
    for (const [role, token] of Object.entries(THEME_TOKEN_ROLES.shapes)) {
      const v = rootStyle.getPropertyValue(token).trim();
      if (isSafeLength(v)) out[role] = v;
    }
  } finally {
    probe.remove();
  }
  return out;
}

/** The `x-openwop-app.themeTokens` envelope: the mode plus the filtered roles. */
export function themeTokensEvent(theme: PluginColorScheme, tokens: ThemeTokens): {
  openwop: typeof UI_PLUGIN_PROTOCOL; type: 'event'; event: typeof THEME_TOKENS_EVENT; data: { theme: PluginColorScheme; tokens: ThemeTokens };
} {
  return { openwop: UI_PLUGIN_PROTOCOL, type: 'event', event: THEME_TOKENS_EVENT, data: { theme, tokens } };
}

/** Both theme messages, in the order a plugin receives them. */
export function themeMessages(theme: PluginColorScheme, doc: Document = document): unknown[] {
  return [themeChangedEvent(theme), themeTokensEvent(theme, readThemeTokens(doc))];
}
