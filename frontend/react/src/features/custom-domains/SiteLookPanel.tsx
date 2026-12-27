/**
 * ADR 1363 — Site styles: the look of the pages on this organisation's own addresses,
 * beside the page itself. Colours are saved to a brand (emails and pages agree), layout
 * to the site. Changes are a draft until Publish; Undo returns the look before.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { generateTheme, STOCK_ACCENT, type ThemeInputs } from '../../brand/theme/generate.js';
import { parseColorToRgb, rgbToHex } from '../../brand/theme/oklch.js';
import { Button } from '../../ui/Button.js';
import { ColorField } from '../../ui/ColorField.js';
import { Field } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { SkeletonRows } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { toast } from '../../ui/toast.js';
import { confirm } from '../../ui/confirm.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useUnsavedChangesWarning } from '../../ui/useUnsavedChangesWarning.js';
import { listPages, type Page } from '../cms/cmsClient.js';
import { releasesPath } from '../cms/releaseParts.js';
import { SitePreview } from '../cms/SitePreview.js';
import {
  discardSiteLookDraft, getSiteLook, publishSiteLook, saveSiteLookDraft, SITE_FONT_NAMES, SITE_STYLE_CHOICES, SiteLookInReleaseError, SiteLookMovedError, undoSiteLook,
  type SiteLook, type SiteLookView, type SiteStyleKey, type SiteTheme,
} from './domainsClient.js';

const STYLE_KEYS = Object.keys(SITE_STYLE_CHOICES) as SiteStyleKey[];
/** What people change first; the rest waits under "More choices". */
const FIRST_STYLES: readonly SiteStyleKey[] = ['headingFont', 'bodyFont', 'button'];
/** The choice that is today's look, shown when none is stored. */
const DEFAULTS: Record<SiteStyleKey, string> = { typeScale: 'standard', spacing: 'standard', width: 'standard', button: 'rounded', sectionRule: 'line', scheme: 'device', headingFont: 'standard', bodyFont: 'standard' };
const THEME_CHOICES = { radius: ['sm', 'md', 'lg'], motion: ['calm', 'lively', 'subtle'], contrastLevel: ['standard', 'medium', 'high'] } as const;
const THEME_DEFAULTS = { radius: 'md', motion: 'calm', contrastLevel: 'standard' } as const;

/** The look being edited: the draft, else the live one with its brand's own colours. */
function startOf(view: SiteLookView): SiteLook {
  const from = view.draft ?? view.live;
  const theme = view.draft?.theme ?? view.brands.find((b) => b.id === from.brandId)?.theme ?? {};
  return { brandId: from.brandId, theme, style: from.style };
}

/** Links and buttons are darkened when the chosen colour is too light to read. */
function accentIsAdjusted(theme: SiteTheme): boolean {
  if (!theme.accentSeed || !parseColorToRgb(theme.accentSeed)) return false;
  const { light } = generateTheme(theme as ThemeInputs);
  return Boolean(light['--clay-text']) && light['--clay-text'] !== light['--clay'];
}

export function SiteLookPanel({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('custom-domains');
  const [view, setView] = useState<SiteLookView | null>(null);
  const [look, setLook] = useState<SiteLook | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [failed, setFailed] = useState(false);
  const [moved, setMoved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // App migration 28 keeps this off where a site was already up: styles are saved there,
  // and visitors get plain pages until it is on. A failed read is not an "off".
  const designed = useFeatureAccess('custom-domains.designed-pages');
  const plain = !designed.enabled && !designed.loading && !designed.resolutionFailed;

  useEffect(() => {
    let live = true;
    setFailed(false);
    getSiteLook(orgId).then((v) => { if (live) { setView(v); setLook(startOf(v)); } }, () => { if (live) setFailed(true); });
    // The page beside the choices: the home page, else any page visitors can open.
    listPages(orgId).then((pages) => {
      const open = pages.filter((p) => p.status === 'published');
      if (live) setPage(open.find((p) => p.slug === 'home') ?? open[0] ?? null);
    }, () => { /* no preview; the choices still work */ });
    return () => { live = false; };
  }, [orgId, attempt]);

  const ready = view !== null;
  useEffect(() => { if (ready && window.location.hash === '#site-styles') document.getElementById('site-styles')?.scrollIntoView?.(); }, [ready]);

  const dirty = useMemo(() => Boolean(view && look && JSON.stringify(look) !== JSON.stringify(startOf(view))), [view, look]);
  useUnsavedChangesWarning(dirty);

  if (failed) {
    return (
      <StateCard announce title={t('lookLoadFailedTitle')} body={t('lookLoadFailed')}
        action={<Button variant="secondary" size="sm" onClick={() => setAttempt((a) => a + 1)}>{t('retry')}</Button>} />
    );
  }
  if (!view || !look) return <SkeletonRows rows={3} columns={['40%', '60%']} />;

  const theme = look.theme ?? {};
  const locked = view.mayDesign === false;
  const brand = view.brands.find((b) => b.id === look.brandId) ?? null;
  const setTheme = (patch: Partial<SiteTheme>): void => setLook({ ...look, theme: { ...theme, ...patch } });
  const colour = parseColorToRgb(theme.accentSeed ?? STOCK_ACCENT);
  const styleField = (k: SiteStyleKey): JSX.Element => (
    <Field key={k} label={t(`look_${k}`)}>
      {(w) => (
        <select {...w} value={look.style[k] ?? DEFAULTS[k]} disabled={busy || locked} onChange={(e) => setLook({ ...look, style: { ...look.style, [k]: e.target.value } })}>
          {SITE_STYLE_CHOICES[k].map((v) => <option key={v} value={v}>{t(`look_${k}_${v}`, { defaultValue: (SITE_FONT_NAMES as Readonly<Record<string, string>>)[v] ?? v })}</option>)}
        </select>
      )}
    </Field>
  );
  /** The workspace's own brands' colours, this site's brand first. The app's are not the client's. */
  const brandColours = [...view.brands].sort((a, b) => Number(b.id === look.brandId) - Number(a.id === look.brandId))
    .flatMap((b) => { const rgb = b.theme.accentSeed ? parseColorToRgb(b.theme.accentSeed) : null; return rgb ? [{ value: rgbToHex(rgb), label: b.name }] : []; })
    .filter((c, i, all) => all.findIndex((x) => x.value === c.value) === i).slice(0, 6);

  const run = async (work: () => Promise<SiteLookView>, done: string): Promise<void> => {
    setBusy(true);
    try {
      const next = await work();
      setView(next); setLook(startOf(next)); setMoved(false);
      toast.success(done);
    } catch (e) {
      if (e instanceof SiteLookMovedError) {
        // Keep what is on screen, drop the stale draft: the next Publish starts from the
        // look that is live now, and the person has been told.
        setMoved(true);
        await discardSiteLookDraft(orgId).then(setView, () => undefined);
      } else if (e instanceof SiteLookInReleaseError) {
        toast.error(t('lookInReleaseRefused'));
        await getSiteLook(orgId).then(setView, () => undefined);
      } else toast.error(e instanceof Error && e.message ? e.message : t('lookFailed'));
    } finally { setBusy(false); }
  };
  const publish = (): Promise<void> => run(async () => {
    const saved = await saveSiteLookDraft(orgId, look, view.version);
    return publishSiteLook(orgId, saved.version);
  }, plain ? t('lookSavedPlain') : t('lookPublished'));
  const undo = async (): Promise<void> => {
    if (dirty && !(await confirm({ title: t('lookUndoTitle'), body: t('lookUndoBody'), confirmLabel: t('lookUndo') }))) return;
    await run(() => undoSiteLook(orgId, view.version), plain ? t('lookSavedPlain') : t('lookUndone'));
  };

  return (
    <section id="site-styles" className="surface-card u-p-4 u-grid u-gap-3" aria-labelledby="site-styles-title">
      <div>
        <h2 id="site-styles-title" className="u-m-0">{t('lookTitle')}</h2>
        <p className="muted u-m-0">{t('lookLede')}</p>
      </div>
      {plain ? <Notice variant="warning">{t('lookPlain')}</Notice> : null}
      {locked ? <Notice variant="info">{t('lookDesignersOnly')}</Notice> : null}
      {view.release ? (
        <Notice variant="info" actions={<Link className="secondary btn-sm" to={releasesPath(orgId, view.release.releaseId)}>{t('lookOpenRelease')}</Link>}>{t('lookInRelease', { name: view.release.name })}</Notice>
      ) : null}
      {moved ? <Notice variant="warning">{t('lookMoved')}</Notice> : null}
      <div className="site-look">
        <div className="u-grid u-gap-3">
          <Field label={t('lookBrand')} help={brand ? (brand.otherSites > 0 ? t('lookBrandShared', { name: brand.name, count: brand.otherSites }) : t('lookBrandHelp', { name: brand.name })) : t('lookBrandNew')}>
            {(w) => (
              <select {...w} value={look.brandId ?? ''} disabled={busy || locked} onChange={(e) => {
                const id = e.target.value || null;
                setLook({ ...look, brandId: id, theme: view.brands.find((b) => b.id === id)?.theme ?? {} });
              }}>
                <option value="">{t('lookBrandNone')}</option>
                {view.brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            )}
          </Field>
          <Field label={t('lookAccent')} labelPlacement="above" help={accentIsAdjusted(theme) ? t('lookAccentAdjusted') : undefined}>
            {(w) => <ColorField id={w.id} allowNone={false} disabled={busy || locked} hexAriaLabel={t('lookAccent')} offered={brandColours} value={colour ? rgbToHex(colour) : (theme.accentSeed ?? '')} onChange={(v) => { if (v) setTheme({ accentSeed: v }); }} />}
          </Field>
          {FIRST_STYLES.map(styleField)}
          <details>
            <summary className="u-label-sm">{t('lookMore')}</summary>
            <div className="u-grid u-gap-2 u-mt-2">
              {STYLE_KEYS.filter((k) => !FIRST_STYLES.includes(k)).map(styleField)}
              {(Object.keys(THEME_CHOICES) as Array<keyof typeof THEME_CHOICES>).map((k) => (
                <Field key={k} label={t(`look_${k}`)}>
                  {(w) => (
                    <select {...w} value={theme[k] ?? THEME_DEFAULTS[k]} disabled={busy || locked} onChange={(e) => setTheme({ [k]: e.target.value })}>
                      {THEME_CHOICES[k].map((v) => <option key={v} value={v}>{t(`look_${k}_${v}`)}</option>)}
                    </select>
                  )}
                </Field>
              ))}
            </div>
          </details>
        </div>
        <div className="u-grid u-gap-2">
          {page ? (
            <SitePreview active orgId={orgId} pageId={page.pageId} title={page.title} sections={page.sections} locale="" look={look}>
              <p className="muted">{t('lookNoAddress')}</p>
            </SitePreview>
          ) : <p className="muted">{t('lookNoPage')}</p>}
        </div>
      </div>
      <div className="action-bar">
        <Button variant="primary" disabled={busy || locked || Boolean(view.release) || (!dirty && !view.draft)} onClick={() => { void publish(); }}>{t('lookPublish')}</Button>
        <Button variant="secondary" disabled={busy || locked || !dirty} onClick={() => { void run(() => saveSiteLookDraft(orgId, look, view.version), t('lookSaved')); }}>{t('lookSave')}</Button>
        {view.draft ? <Button variant="quiet" disabled={busy || locked} onClick={() => { void run(() => discardSiteLookDraft(orgId), t('lookDiscarded')); }}>{t('lookDiscard')}</Button> : null}
        {view.canUndo && !view.release ? <Button variant="quiet" disabled={busy || locked} onClick={() => { void undo(); }}>{t('lookUndo')}</Button> : null}
      </div>
    </section>
  );
}
