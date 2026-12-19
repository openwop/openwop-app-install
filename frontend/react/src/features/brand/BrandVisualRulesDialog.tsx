/**
 * Campaign Studio BRD-01 (part) — the editor for a brand's visual rules.
 *
 * The ad renderer and the brand-lock pre-flight rule enforce these (ADR 0946 D4): where
 * the logo may sit and how small it may get, which text and background colours and which
 * fonts are allowed, and a disclaimer every creative must carry. They could be set only
 * through the API, so a brand's rules were whatever a script last wrote.
 *
 * Saved through the brand's own PATCH as the whole `creativeLocks` object. The server
 * re-validates everything and asks for governance-change authority; this dialog only
 * refuses what the server would silently DROP (a malformed colour, a font with CSS
 * characters, a zone off the canvas), because a dropped rule reads as a saved one.
 * The two nudge bounds the dialog does not show are sent back unchanged.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { CheckboxField, TextField, TextareaField } from '../../ui/Field.js';
import { PlusIcon, SaveIcon, TrashIcon } from '../../ui/icons/index.js';
import { updateBrand, type Brand, type BrandCreativeLocks } from './brandClient.js';

/** The server's own bounds (`brandService.sanitizeCreativeLocks`). */
export const LOCK_LIST_MAX = 24;
export const MAX_ZONES = 8;
export const MAX_LOGO_PX = 2000;
export const DISCLAIMER_MAX = 4000;
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const FONT = /^[a-z0-9 ,"'._-]+$/i;

interface ZoneText { x: string; y: string; w: string; h: string }
export interface VisualRulesForm {
  logoRequired: boolean;
  minPx: string;
  zones: ZoneText[];
  textColours: string;
  backgroundColours: string;
  fonts: string;
  disclaimer: string;
}

export type VisualRulesProblem =
  | { field: 'textColours' | 'backgroundColours'; kind: 'bad_colour'; value: string }
  | { field: 'textColours' | 'backgroundColours' | 'fonts'; kind: 'too_many' }
  | { field: 'fonts'; kind: 'bad_font'; value: string }
  | { field: 'zones'; kind: 'bad_zone' | 'too_many_zones'; index?: number }
  | { field: 'minPx'; kind: 'bad_min_px' };

/** Colours: one per line or comma, lower-cased so one colour in upper and lower case is one entry. */
const lines = (raw: string): string[] => [...new Set(raw.split(/[\n,]/).map((v) => v.trim().toLowerCase()).filter(Boolean))];
const fontLines = (raw: string): string[] => [...new Set(raw.split('\n').map((v) => v.trim()).filter(Boolean))];

export function formOf(locks: BrandCreativeLocks | undefined): VisualRulesForm {
  return {
    logoRequired: locks?.logo?.required === true,
    minPx: locks?.logo && locks.logo.minPx > 0 ? String(locks.logo.minPx) : '',
    zones: (locks?.logo?.zones ?? []).map((z) => ({ x: String(z.x), y: String(z.y), w: String(z.w), h: String(z.h) })),
    textColours: (locks?.textColours ?? []).join('\n'),
    backgroundColours: (locks?.backgroundColours ?? []).join('\n'),
    fonts: (locks?.fonts ?? []).join('\n'),
    disclaimer: locks?.requiredDisclaimer ?? '',
  };
}

/** Everything the server would drop without saying so. Empty ⇒ safe to send. */
export function problemsOf(f: VisualRulesForm): VisualRulesProblem[] {
  const out: VisualRulesProblem[] = [];
  for (const field of ['textColours', 'backgroundColours'] as const) {
    const list = lines(f[field]);
    const bad = list.find((c) => !HEX.test(c));
    if (bad) out.push({ field, kind: 'bad_colour', value: bad });
    else if (list.length > LOCK_LIST_MAX) out.push({ field, kind: 'too_many' });
  }
  const fonts = fontLines(f.fonts);
  const badFont = fonts.find((x) => !FONT.test(x));
  if (badFont) out.push({ field: 'fonts', kind: 'bad_font', value: badFont });
  else if (fonts.length > LOCK_LIST_MAX) out.push({ field: 'fonts', kind: 'too_many' });
  if (f.zones.length > MAX_ZONES) out.push({ field: 'zones', kind: 'too_many_zones' });
  f.zones.forEach((z, index) => {
    const [x, y, w, h] = [z.x, z.y, z.w, z.h].map((v) => (v.trim() === '' ? NaN : Number(v)));
    const ok = [x, y, w, h].every((n) => Number.isFinite(n) && n! >= 0 && n! <= 100) && w! > 0 && h! > 0 && x! + w! <= 100 && y! + h! <= 100;
    if (!ok) out.push({ field: 'zones', kind: 'bad_zone', index });
  });
  if (f.minPx.trim() !== '') {
    const n = Number(f.minPx);
    if (!Number.isInteger(n) || n < 0 || n > MAX_LOGO_PX) out.push({ field: 'minPx', kind: 'bad_min_px' });
  }
  return out;
}

/** The whole object to save, or `null` to clear the rules when nothing is set. Call
 *  only when `problemsOf` is empty. */
export function locksOf(f: VisualRulesForm, stored: BrandCreativeLocks | undefined): BrandCreativeLocks | null {
  const textColours = lines(f.textColours);
  const backgroundColours = lines(f.backgroundColours);
  const fonts = fontLines(f.fonts);
  const zones = f.zones.map((z) => ({ x: Number(z.x), y: Number(z.y), w: Number(z.w), h: Number(z.h) }));
  const minPx = f.minPx.trim() === '' ? 0 : Number(f.minPx);
  const disclaimer = f.disclaimer.trim();
  const hasLogo = f.logoRequired || zones.length > 0 || minPx > 0;
  if (!hasLogo && textColours.length === 0 && backgroundColours.length === 0 && fonts.length === 0 && !disclaimer) return null;
  return {
    ...(hasLogo ? { logo: { required: f.logoRequired, zones, minPx } } : {}),
    textColours, backgroundColours, fonts,
    overrideBounds: stored?.overrideBounds ?? { maxScale: 1.25, maxOffsetPct: 10 },
    ...(disclaimer ? { requiredDisclaimer: disclaimer } : {}),
  };
}

export function BrandVisualRulesDialog({ brand, onClose, onSaved }: { brand: Brand; onClose: () => void; onSaved: () => void }): JSX.Element {
  const { t } = useTranslation('brand');
  const [f, setF] = useState<VisualRulesForm>(() => formOf(brand.creativeLocks));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problems = problemsOf(f);
  const problemFor = (field: VisualRulesProblem['field']): string | undefined => {
    const p = problems.find((x) => x.field === field);
    if (!p) return undefined;
    if (p.kind === 'bad_colour') return t('visualBadColour', { value: p.value });
    if (p.kind === 'bad_font') return t('visualBadFont', { value: p.value });
    if (p.kind === 'too_many') return t('visualTooMany', { max: LOCK_LIST_MAX });
    if (p.kind === 'too_many_zones') return t('visualTooManyZones', { max: MAX_ZONES });
    if (p.kind === 'bad_zone') return t('visualBadZone', { n: (p.index ?? 0) + 1 });
    return t('visualBadMinPx', { max: MAX_LOGO_PX });
  };
  const setZone = (i: number, k: keyof ZoneText, v: string): void => setF({ ...f, zones: f.zones.map((z, j) => (j === i ? { ...z, [k]: v } : z)) });

  const save = async (): Promise<void> => {
    if (problems.length > 0) return;
    setSaving(true);
    setError(null);
    try {
      await updateBrand(brand.id, { creativeLocks: locksOf(f, brand.creativeLocks), expectedUpdatedAt: brand.updatedAt });
      onSaved();
    } catch (e) {
      const status = (e as { status?: number }).status;
      setError(status === 409 ? t('saveConflict') : status === 403 ? t('visualForbidden') : ((e instanceof Error && e.message) || t('saveFailed')));
      setSaving(false);
    }
  };

  const zoneProblem = problemFor('zones');
  return (
    <Modal label={t('visualTitle', { name: brand.name })} onClose={onClose} showClose error={error} errorAnnounce={error ?? undefined}>
      <h2 className="u-mt-0">{t('visualTitle', { name: brand.name })}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('visualLede')}</p>
      <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <fieldset className="u-border-none u-p-0 u-grid u-gap-2">
          <legend className="u-fw-600 u-mb-2">{t('visualSecLogo')}</legend>
          <CheckboxField label={t('visualLogoRequired')} checked={f.logoRequired} disabled={saving} onChange={(e) => setF({ ...f, logoRequired: e.target.checked })} />
          <TextField label={t('visualMinPx')} help={t('visualMinPxHelp')} error={problemFor('minPx')} inputMode="numeric" value={f.minPx} disabled={saving} onChange={(e) => setF({ ...f, minPx: e.target.value })} />
          <p className="muted u-fs-13 u-m-0">{t('visualZonesHelp')}</p>
          {f.zones.map((z, i) => (
            <div key={i} className="u-flex u-gap-2 u-items-end" role="group" aria-label={t('visualZoneN', { n: i + 1 })}>
              {(['x', 'y', 'w', 'h'] as const).map((k) => (
                <TextField key={k} label={t(`visualZone_${k}`)} inputMode="decimal" value={z[k]} disabled={saving} onChange={(e) => setZone(i, k, e.target.value)} />
              ))}
              <Button type="button" variant="quiet" size="sm" aria-label={t('visualZoneRemove', { n: i + 1 })} disabled={saving} onClick={() => setF({ ...f, zones: f.zones.filter((_, j) => j !== i) })}><TrashIcon size={15} /></Button>
            </div>
          ))}
          {zoneProblem ? <div className="field-error" role="alert">{zoneProblem}</div> : null}
          <span>
            <Button type="button" variant="secondary" size="sm" disabled={saving || f.zones.length >= MAX_ZONES} onClick={() => setF({ ...f, zones: [...f.zones, { x: '', y: '', w: '', h: '' }] })}><PlusIcon size={13} /> {t('visualZoneAdd')}</Button>
          </span>
        </fieldset>

        <fieldset className="u-border-none u-p-0 u-grid u-gap-2">
          <legend className="u-fw-600 u-mb-2">{t('visualSecColours')}</legend>
          <TextareaField label={t('visualTextColours')} help={t('visualColoursHelp')} error={problemFor('textColours')} rows={3} value={f.textColours} disabled={saving} onChange={(e) => setF({ ...f, textColours: e.target.value })} />
          <TextareaField label={t('visualBackgroundColours')} help={t('visualColoursHelp')} error={problemFor('backgroundColours')} rows={3} value={f.backgroundColours} disabled={saving} onChange={(e) => setF({ ...f, backgroundColours: e.target.value })} />
        </fieldset>

        <fieldset className="u-border-none u-p-0 u-grid u-gap-2">
          <legend className="u-fw-600 u-mb-2">{t('visualSecFonts')}</legend>
          <TextareaField label={t('visualFonts')} help={t('visualFontsHelp')} error={problemFor('fonts')} rows={3} value={f.fonts} disabled={saving} onChange={(e) => setF({ ...f, fonts: e.target.value })} />
        </fieldset>

        <fieldset className="u-border-none u-p-0 u-grid u-gap-2">
          <legend className="u-fw-600 u-mb-2">{t('visualSecDisclaimer')}</legend>
          <TextareaField label={t('visualDisclaimer')} help={t('visualDisclaimerHelp')} rows={3} maxLength={DISCLAIMER_MAX} value={f.disclaimer} disabled={saving} onChange={(e) => setF({ ...f, disclaimer: e.target.value })} />
        </fieldset>

        <div className="action-bar u-justify-end">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" disabled={saving || problems.length > 0} aria-busy={saving}><SaveIcon aria-hidden /> {saving ? t('common:saving') : t('common:save')}</Button>
        </div>
      </form>
    </Modal>
  );
}
