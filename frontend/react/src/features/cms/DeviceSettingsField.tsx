/**
 * Campaign Studio PAG-04 (ADR 1287) — a section's settings for one kind of screen.
 *
 * The field edits ONE device at a time: the one the editor previews (the page's
 * Desktop / Tablet / Mobile preview, through `PreviewDeviceContext`), or another the
 * author picks here. A change touches only that device's settings, so "hide this on
 * mobile" leaves desktop and tablet exactly as they were. The summary under it says
 * which screens differ from the page's look.
 */
import { createContext, useContext, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/Notice.js';
import {
  cleanResponsive, DEVICE_ALIGNS, DEVICE_ORDER_MAX, DEVICE_SIZES, DEVICE_SPACINGS, DEVICES,
  type Device, type DeviceSetting, type ResponsiveSettings,
} from './sectionDevices.js';

/** The device the page editor is previewing, for the field's starting device. */
export const PreviewDeviceContext = createContext<Device>('desktop');

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function DeviceSettingsField({ d, onChange }: { d: Record<string, unknown>; onChange: (data: Record<string, unknown>) => void }): JSX.Element {
  const { t } = useTranslation('cms');
  const previewing = useContext(PreviewDeviceContext);
  // The author's pick holds only while the preview stays on the screen it was made
  // on: switching the preview moves the field to the newly previewed screen.
  const [picked, setPicked] = useState<{ on: Device; device: Device } | null>(null);
  const device: Device = picked && picked.on === previewing ? picked.device : previewing;
  const setDevice = (x: Device): void => setPicked({ on: previewing, device: x });
  const groupId = useId();
  const all: ResponsiveSettings = cleanResponsive(d.responsive) ?? {};
  const cur: DeviceSetting = all[device] ?? {};

  /** Writes one setting of the chosen device; the rest of `responsive` is untouched. */
  const set = (patch: Partial<Record<keyof DeviceSetting, unknown>>): void => {
    const nextDevice: Record<string, unknown> = { ...cur };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === '' || v === false) delete nextDevice[k];
      else nextDevice[k] = v;
    }
    const next = cleanResponsive({ ...all, [device]: nextDevice });
    if (next) { onChange({ ...d, responsive: next }); return; }
    const { responsive: _drop, ...rest } = d;
    onChange(rest);
  };

  const differs = DEVICES.filter((x) => all[x]);
  const hiddenEverywhere = DEVICES.every((x) => all[x]?.hidden);
  const legend = t('deviceSettingsLabel');
  return (
    <fieldset className="u-grid u-gap-2 u-mt-2" data-testid="device-settings">
      <legend className="u-label-sm">{legend}</legend>
      <div role="radiogroup" aria-labelledby={`${groupId}-for`} className="u-flex u-flex-wrap u-items-center u-gap-2">
        <span id={`${groupId}-for`} className="u-label-sm">{t('deviceSettingsFor')}</span>
        {DEVICES.map((x) => (
          <label key={x} className="u-flex u-items-center u-gap-1">
            <input type="radio" name={`${groupId}-device`} value={x} checked={device === x} onChange={() => setDevice(x)} />
            {t(`device${cap(x)}`)}{all[x] ? ' •' : ''}
          </label>
        ))}
      </div>
      <label className="u-flex u-items-center u-gap-2">
        <input type="checkbox" checked={cur.hidden === true} onChange={(e) => set({ hidden: e.target.checked || undefined })} />
        {t('deviceHide', { device: t(`device${cap(device)}`) })}
      </label>
      <div className="u-grid u-gap-2">
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('deviceOrder')}</span>
          <select value={cur.order ?? ''} onChange={(e) => set({ order: e.target.value ? Number(e.target.value) : undefined })}>
            <option value="">{t('deviceOrderPage')}</option>
            {Array.from({ length: DEVICE_ORDER_MAX }, (_v, i) => <option key={i + 1} value={i + 1}>{t('deviceOrderAt', { n: i + 1 })}</option>)}
          </select>
        </label>
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('deviceSpacing')}</span>
          <select value={cur.spacing ?? ''} onChange={(e) => set({ spacing: e.target.value })}>
            <option value="">{t('deviceAsPage')}</option>
            {DEVICE_SPACINGS.map((v) => <option key={v} value={v}>{t(`deviceSpacing_${v}`)}</option>)}
          </select>
        </label>
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('deviceAlign')}</span>
          <select value={cur.align ?? ''} onChange={(e) => set({ align: e.target.value })}>
            <option value="">{t('deviceAsPage')}</option>
            {DEVICE_ALIGNS.map((v) => <option key={v} value={v}>{t(`deviceAlign_${v}`)}</option>)}
          </select>
        </label>
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('deviceSize')}</span>
          <select value={cur.size ?? ''} onChange={(e) => set({ size: e.target.value })}>
            <option value="">{t('deviceAsPage')}</option>
            {DEVICE_SIZES.map((v) => <option key={v} value={v}>{t(`deviceSize_${v}`)}</option>)}
          </select>
        </label>
        <label className="u-flex u-items-center u-gap-2">
          <input type="checkbox" checked={cur.oneColumn === true} onChange={(e) => set({ oneColumn: e.target.checked || undefined })} />
          {t('deviceOneColumn')}
        </label>
      </div>
      <span className="u-label-sm muted" data-testid="device-settings-summary">
        {differs.length === 0 ? t('deviceSummaryNone') : t('deviceSummary', { devices: differs.map((x) => t(`device${cap(x)}`)).join(', ') })}
      </span>
      {cur.order !== undefined ? <span className="u-label-sm muted">{t('deviceOrderHint')}</span> : null}
      {hiddenEverywhere ? <Notice variant="warning" announce={t('deviceHiddenEverywhere')}>{t('deviceHiddenEverywhere')}</Notice> : null}
    </fieldset>
  );
}
