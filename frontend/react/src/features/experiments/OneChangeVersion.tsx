/**
 * ADR 1290 (EXP-02) — make a test variant that changes ONE section of the live
 * page: its headline, its text, the form or the offer it names. The server copies
 * the live page and refuses anything that is not one real change, so a test that
 * uses it measures that change alone. Saving needs publish rights (the arm serves
 * it to the public once the test starts); a refusal is shown as the server says it.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { toast } from '../../ui/toast.js';
import { createOneChangeVersion, getPage, type Page, type PageVersionSummary, type Section } from '../cms/cmsClient.js';

/** The fields a person can retype here: text and numbers (a form or product id is text). */
function editableFields(section: Section): Array<[string, string | number]> {
  return Object.entries(section.data).filter((e): e is [string, string | number] => typeof e[1] === 'string' || typeof e[1] === 'number');
}

/** A short, recognisable name for a section: its position, type and first text. */
function sectionLabel(section: Section, i: number): string {
  const first = editableFields(section).find(([, v]) => typeof v === 'string' && v.trim());
  const preview = first ? String(first[1]).trim().slice(0, 40) : '';
  return `${i + 1}. ${section.type}${preview ? ` — ${preview}` : ''}`;
}

export function OneChangeVersion({ orgId, pageId, onMade }: { orgId: string; pageId: string; onMade: (v: PageVersionSummary) => void }): JSX.Element {
  const { t } = useTranslation('experiments');
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [failed, setFailed] = useState(false);
  const [sectionId, setSectionId] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPage(null); setSectionId(''); setDraft({}); setFailed(false);
    if (!open) return;
    let live = true;
    getPage(orgId, pageId).then((p) => { if (live) setPage(p); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [open, orgId, pageId]);

  const sections = useMemo(() => (page?.sections ?? []).filter((s) => !s.ref), [page]);
  const section = sections.find((s) => s.sectionId === sectionId);
  const fields = section ? editableFields(section) : [];
  const changed = fields.filter(([k, v]) => draft[k] !== undefined && draft[k] !== String(v));

  const save = async (): Promise<void> => {
    if (!page || !section || changed.length === 0) return;
    setBusy(true);
    try {
      const out: Record<string, string | number> = {};
      for (const [k, v] of changed) out[k] = typeof v === 'number' ? Number(draft[k]) : draft[k]!;
      const made = await createOneChangeVersion(orgId, pageId, { sectionId: section.sectionId, fields: out });
      onMade({
        versionId: made.versionId, version: made.version, origin: 'variant',
        variantOf: { baseVersion: made.version, sectionId: made.sectionId, fields: made.fields },
        snapshot: { title: page.title, slug: page.slug }, publishedAt: new Date().toISOString(), publishedBy: '',
      });
      toast.success(t('oneChangeMade'));
      setOpen(false);
    } catch (e) { toast.error(e instanceof Error ? e.message : t('oneChangeFailed')); }
    finally { setBusy(false); }
  };

  if (!open) {
    return <Button variant="secondary" className="u-w-auto" onClick={() => setOpen(true)}>{t('oneChangeOpen')}</Button>;
  }
  return (
    <fieldset className="field surface-card u-p-3 u-grid u-gap-2">
      <legend className="field-label">{t('oneChangeOpen')}</legend>
      <p className="u-label-sm muted u-m-0">{t('oneChangeHelp')}</p>
      {failed ? <Notice variant="error" announce={t('oneChangeLoadFailed')}>{t('oneChangeLoadFailed')}</Notice>
        : !page ? <span className="u-label-sm muted">{t('oneChangeLoading')}</span>
        : page.status !== 'published' ? <Notice variant="info">{t('oneChangeNotPublished')}</Notice>
        : (
          <>
            <label className="u-grid u-gap-1">
              <span className="u-label-sm">{t('oneChangeSection')}</span>
              <select value={sectionId} onChange={(e) => { setSectionId(e.target.value); setDraft({}); }}>
                <option value="">{t('choose')}</option>
                {sections.map((s, i) => <option key={s.sectionId} value={s.sectionId}>{sectionLabel(s, i)}</option>)}
              </select>
            </label>
            {section && fields.length === 0 ? <span className="u-label-sm muted">{t('oneChangeNoFields')}</span> : null}
            {fields.map(([k, v]) => (
              <label key={k} className="u-grid u-gap-1">
                <span className="u-label-sm">{k}</span>
                <input type={typeof v === 'number' ? 'number' : 'text'} value={draft[k] ?? String(v)} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))} />
              </label>
            ))}
            {section && fields.length > 0 && changed.length === 0 ? <span className="u-label-sm muted">{t('oneChangeNothing')}</span> : null}
          </>
        )}
      <div className="u-flex u-gap-2">
        <Button variant="primary" className="u-w-auto" loading={busy} disabled={busy || changed.length === 0} onClick={() => void save()}>{t('oneChangeCreate')}</Button>
        <Button variant="quiet" className="u-w-auto" onClick={() => setOpen(false)}>{t('oneChangeCancel')}</Button>
      </div>
    </fieldset>
  );
}
