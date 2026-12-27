/**
 * Campaign Studio PAG-04 (ADR 1287) — a section's settings for one kind of screen.
 *
 * A section may differ on desktop, tablet and mobile: hidden, placed at another
 * position, with more or less space around it, aligned differently, its type a size
 * smaller or larger, or its columns stacked into one. Each setting is a closed choice;
 * anything else is dropped, never guessed (as with every presentation option, ADR 0920).
 *
 * The settings reach the page as `data-owp-*` attributes on the section's root, from
 * the SPA renderer and the server prerender alike, and ONE block of CSS (`deviceCss()`)
 * applies them per screen width. The same block sits in the app stylesheet and the
 * custom-domain stylesheet.
 *
 * KEEP IN STEP: this file is a copy of `frontend/react/src/features/cms/sectionDevices.ts`
 * (the SPA renderer's). `backend/typescript/test/adr0384-section-html.test.ts` fails when the
 * two differ in what they accept or emit, or when either stylesheet's block differs
 * from `deviceCss()`.
 */

export const DEVICES = ['desktop', 'tablet', 'mobile'] as const;
export type Device = (typeof DEVICES)[number];
export const DEVICE_SPACINGS = ['none', 'compact', 'roomy'] as const;
export const DEVICE_ALIGNS = ['start', 'center', 'end'] as const;
export const DEVICE_SIZES = ['smaller', 'larger'] as const;
/** The highest position a section can be given on one kind of screen. */
export const DEVICE_ORDER_MAX = 20;

export interface DeviceSetting {
  hidden?: true;
  /** 1–20: the section's place on this kind of screen; sections with none keep page order after them. */
  order?: number;
  spacing?: (typeof DEVICE_SPACINGS)[number];
  align?: (typeof DEVICE_ALIGNS)[number];
  size?: (typeof DEVICE_SIZES)[number];
  /** Every grid in the section becomes one column. */
  oneColumn?: true;
}
export type ResponsiveSettings = Partial<Record<Device, DeviceSetting>>;

/** The widths each kind of screen covers. The editor's preview frames (834 and 390
 *  pixels wide) fall inside tablet and mobile. */
export const DEVICE_MEDIA: Record<Device, string> = {
  desktop: '(min-width: 1024px)',
  tablet: '(min-width: 600px) and (max-width: 1023px)',
  mobile: '(max-width: 599px)',
};
const CODE: Record<Device, string> = { desktop: 'd', tablet: 't', mobile: 'm' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const pick = <T extends string>(set: readonly T[], v: unknown): T | undefined => (typeof v === 'string' && (set as readonly string[]).includes(v) ? (v as T) : undefined);

/** The settings a section may keep: only known devices and known choices. Undefined
 *  when nothing is left, so a section that sets nothing stores nothing. */
export function cleanResponsive(raw: unknown): ResponsiveSettings | undefined {
  if (!isObj(raw)) return undefined;
  const out: ResponsiveSettings = {};
  for (const device of DEVICES) {
    const v = raw[device];
    if (!isObj(v)) continue;
    const s: DeviceSetting = {};
    if (v.hidden === true) s.hidden = true;
    if (typeof v.order === 'number' && Number.isInteger(v.order) && v.order >= 1 && v.order <= DEVICE_ORDER_MAX) s.order = v.order;
    const spacing = pick(DEVICE_SPACINGS, v.spacing);
    if (spacing) s.spacing = spacing;
    const align = pick(DEVICE_ALIGNS, v.align);
    if (align) s.align = align;
    const size = pick(DEVICE_SIZES, v.size);
    if (size) s.size = size;
    if (v.oneColumn === true) s.oneColumn = true;
    if (Object.keys(s).length > 0) out[device] = s;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The attributes a section's root carries for its settings ({} when it has none). */
export function deviceAttrs(raw: unknown): Record<string, string> {
  const r = cleanResponsive(raw);
  if (!r) return {};
  const attrs: Record<string, string> = {};
  const hidden = DEVICES.filter((d) => r[d]?.hidden);
  if (hidden.length > 0) attrs['data-owp-hide'] = hidden.join(' ');
  for (const device of DEVICES) {
    const s = r[device];
    if (!s) continue;
    const c = CODE[device];
    if (s.order !== undefined) attrs[`data-owp-order-${c}`] = String(s.order);
    if (s.spacing) attrs[`data-owp-pad-${c}`] = s.spacing;
    if (s.align) attrs[`data-owp-align-${c}`] = s.align;
    if (s.size) attrs[`data-owp-size-${c}`] = s.size;
    if (s.oneColumn) attrs[`data-owp-cols-${c}`] = 'one';
  }
  return attrs;
}

/** Just the order attributes, for a wrapper that is the flex item in place of the root. */
export function deviceOrderAttrs(raw: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(deviceAttrs(raw)).filter(([k]) => k.startsWith('data-owp-order-')));
}

/** Whether any section is placed by device: the sections' container then lays them
 *  out as a column whose items can be reordered (`data-owp-ordered`). */
export function anyDeviceOrder(sections: ReadonlyArray<{ data?: unknown }>): boolean {
  return sections.some((s) => {
    const r = isObj(s.data) ? cleanResponsive(s.data.responsive) : undefined;
    return !!r && DEVICES.some((d) => r[d]?.order !== undefined);
  });
}

/** The ONE block of CSS that applies the settings. Both stylesheets carry it verbatim
 *  between the markers; a test compares them with this. */
export function deviceCss(): string {
  const lines: string[] = ['[data-owp-ordered] { display: flex; flex-direction: column; }'];
  for (const device of DEVICES) {
    const c = CODE[device];
    const rules: string[] = [
      // Sections with no position on this screen come after the placed ones, in page
      // order. FIRST: it has the same specificity as the positions below, which must win.
      `[data-owp-ordered] > * { order: ${DEVICE_ORDER_MAX + 1}; }`,
      // An editing canvas (`data-owp-show-hidden`) keeps a hidden section on screen,
      // dimmed, so it can still be selected while previewing the screen it is hidden on.
      `[data-owp-hide~="${device}"]:not([data-owp-show-hidden] *) { display: none !important; }`,
      `[data-owp-show-hidden] [data-owp-hide~="${device}"] { opacity: 0.4; }`,
      `[data-owp-pad-${c}="none"] { padding-top: 0 !important; padding-bottom: 0 !important; }`,
      `[data-owp-pad-${c}="compact"] { padding-top: var(--space-5) !important; padding-bottom: var(--space-5) !important; }`,
      `[data-owp-pad-${c}="roomy"] { padding-top: calc(var(--space-6) * 3.5) !important; padding-bottom: calc(var(--space-6) * 3.5) !important; }`,
      ...DEVICE_ALIGNS.map((a) => `[data-owp-align-${c}="${a}"] { text-align: ${a}; }`),
      `[data-owp-size-${c}="smaller"] { zoom: 0.9; }`,
      `[data-owp-size-${c}="larger"] { zoom: 1.12; }`,
      `[data-owp-cols-${c}="one"] * { grid-template-columns: minmax(0, 1fr) !important; }`,
      ...Array.from({ length: DEVICE_ORDER_MAX }, (_v, i) => `[data-owp-order-${c}="${i + 1}"] { order: ${i + 1}; }`),
    ];
    lines.push(`@media ${DEVICE_MEDIA[device]} {`, ...rules.map((r) => `  ${r}`), '}');
  }
  return lines.join('\n');
}
export const DEVICE_CSS_BEGIN = '/* PAG-04 device settings (ADR 1287) — generated by sectionDevices.ts deviceCss(); do not edit by hand. */';
export const DEVICE_CSS_END = '/* end PAG-04 device settings */';
