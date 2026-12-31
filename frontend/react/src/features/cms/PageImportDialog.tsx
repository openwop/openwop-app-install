/**
 * ADR-1320 P2 — bring in a page by its address: the review screen.
 *
 * Step 1 asks for the address and the rights confirmation, and reads the page
 * (`POST …/page-import`, which stores nothing). Step 2 shows what was found: a
 * title to edit, each section with a Keep box, each picture with a Keep box (off by
 * default, since each one is copied into the media library), and what was left out.
 * Nothing is saved until "Create draft" (`POST …/page-import/accept`), which creates
 * a draft that goes through the normal checks and review.
 *
 * Pictures are listed by their description and address, never loaded here: showing
 * one would make the person's browser call the source site.
 *
 * @see docs/adr/1320-page-import-export-and-embed.md
 */
import { useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { CheckboxField, TextField } from '../../ui/Field.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import {
  acceptPageImport, proposePageImport,
  type Page, type PageImportPictureResult, type PageImportProposal, type Section,
} from './cmsClient.js';
import { LimitNote, PAGE_TITLE_MAX, PICTURE_ALT_MAX } from './TextLimits.js';
import './cmsEditor.css';

/** A short line naming what a proposed section says, from the fields an import fills. */
export function sectionSummary(s: Section): string {
  const d = s.data;
  for (const key of ['heading', 'subheading', 'text', 'lede', 'label']) {
    const v = d[key];
    if (typeof v === 'string' && v.trim()) return v.trim().replace(/\s+/g, ' ').slice(0, 140);
  }
  return '';
}

const itemCount = (s: Section): number => {
  const list = Array.isArray(s.data.items) ? s.data.items : Array.isArray(s.data.columns) ? s.data.columns : [];
  return list.length;
};

export function PageImportDialog({ orgId, errorMessage, onCreated, onClose }: {
  orgId: string;
  /** The page's own API-error wording (rate limits, refused addresses). */
  errorMessage: (e: unknown, fallback: string) => string;
  onCreated: (page: Page, pictures: PageImportPictureResult[]) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const [url, setUrl] = useState('');
  const [rights, setRights] = useState(false);
  const [reading, setReading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<PageImportProposal | null>(null);
  const [title, setTitle] = useState('');
  const [keepSections, setKeepSections] = useState<ReadonlySet<string>>(new Set());
  // A description on the page it came from may be longer than ours holds; the person shortens it.
  const [alts, setAlts] = useState<Readonly<Record<string, string>>>({});
  const [keepPictures, setKeepPictures] = useState<ReadonlySet<string>>(new Set());

  const read = async (): Promise<void> => {
    if (!url.trim() || !rights || reading) return;
    setReading(true);
    setError(null);
    try {
      const next = await proposePageImport(orgId, url.trim());
      setProposal(next);
      setTitle(next.title);
      setKeepSections(new Set(next.sections.map((s) => s.sectionId)));
      setKeepPictures(new Set());
    } catch (e) {
      setError(errorMessage(e, t('importReadFailed')));
    } finally {
      setReading(false);
    }
  };

  const kept = proposal ? proposal.sections.filter((s) => keepSections.has(s.sectionId)) : [];
  const chosen = proposal ? proposal.pictures.filter((p) => keepPictures.has(p.url)).map((p) => ({ ...p, alt: alts[p.url] ?? p.alt })) : [];
  const canCreate = !!proposal && kept.length > 0 && !!title.trim() && title.trim().length <= PAGE_TITLE_MAX && chosen.every((p) => p.alt.trim().length <= PICTURE_ALT_MAX) && !creating;

  const create = async (): Promise<void> => {
    if (!proposal || !canCreate) return;
    setCreating(true);
    setError(null);
    try {
      const out = await acceptPageImport(orgId, {
        url: proposal.source.url,
        title: title.trim(),
        sections: kept,
        // A picture placed after a section that was not kept goes to the top, as the server does.
        pictures: chosen,
      });
      onCreated(out.page, out.pictures);
    } catch (e) {
      setError(errorMessage(e, t('importCreateFailed')));
    } finally {
      setCreating(false);
    }
  };

  const toggle = (set: ReadonlySet<string>, key: string, on: boolean): Set<string> => {
    const next = new Set(set);
    if (on) next.add(key); else next.delete(key);
    return next;
  };

  return (
    <Modal onClose={onClose} label={t('importTitle')} className="surface-card hire-modal cms-picker" showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{t('importTitle')}</h2>
        <p className="muted u-fs-13 u-m-0">{t('importLede')}</p>
        {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}

        {!proposal ? (
          <form className="u-grid u-gap-2" onSubmit={(e) => { e.preventDefault(); void read(); }}>
            <TextField
              label={t('importAddress')}
              type="url"
              inputMode="url"
              autoComplete="url"
              placeholder="https://"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <CheckboxField label={t('importRights')} checked={rights} onChange={(e) => setRights(e.target.checked)} />
            <div className="action-bar">
              <Button type="submit" variant="primary" disabled={!url.trim() || !rights || reading}>
                {reading ? t('importReading') : t('importRead')}
              </Button>
            </div>
          </form>
        ) : (
          <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <p className="u-label-sm u-m-0">{t('importFrom', { url: proposal.source.url })}</p>
            {proposal.arranged === 'in_order' ? (
              <Notice variant="info">{t(proposal.arrangedReason === 'too_long' ? 'importInOrderTooLong' : 'importInOrderNoAi')}</Notice>
            ) : null}
            <TextField label={t('importPageTitle')} value={title} onChange={(e) => setTitle(e.target.value)} required />
            <LimitNote value={title} max={PAGE_TITLE_MAX} />

            <fieldset className="u-grid u-gap-1 u-m-0 u-p-0 u-border-0">
              <legend className="u-label-sm">{t('importSections', { kept: kept.length, total: proposal.sections.length })}</legend>
              <ul className="u-list-none u-m-0 u-p-0" role="list">
                {proposal.sections.map((s) => {
                  const summary = sectionSummary(s);
                  const items = itemCount(s);
                  return (
                    <li key={s.sectionId} className="list-row">
                      <CheckboxField
                        label={`${t(`sectionType_${s.type}`, { defaultValue: s.type })}${summary ? ` — ${summary}` : ''}${items > 0 ? ` (${t('importItems', { n: items })})` : ''}`}
                        checked={keepSections.has(s.sectionId)}
                        onChange={(e) => setKeepSections((cur) => toggle(cur, s.sectionId, e.target.checked))}
                      />
                    </li>
                  );
                })}
              </ul>
              {kept.length === 0 ? <p className="u-label-sm u-m-0">{t('importKeepOne')}</p> : null}
            </fieldset>

            {proposal.pictures.length > 0 ? (
              <fieldset className="u-grid u-gap-1 u-m-0 u-p-0 u-border-0">
                <legend className="u-label-sm">{t('importPictures', { kept: chosen.length, total: proposal.pictures.length })}</legend>
                <p className="u-label-sm u-m-0">{t('importPicturesHint')}</p>
                <ul className="u-list-none u-m-0 u-p-0" role="list">
                  {proposal.pictures.map((p) => (
                    <li key={p.url} className="list-row">
                      <CheckboxField
                        label={`${p.alt || t('importPictureNoAlt')} — ${p.url}`}
                        checked={keepPictures.has(p.url)}
                        onChange={(e) => setKeepPictures((cur) => toggle(cur, p.url, e.target.checked))}
                      />
                      {keepPictures.has(p.url) && p.alt.trim().length > PICTURE_ALT_MAX ? (
                        <div className="u-grid u-gap-1">
                          <TextField label={t('altTextLabel')} value={alts[p.url] ?? p.alt} onChange={(e) => setAlts((cur) => ({ ...cur, [p.url]: e.target.value }))} />
                          <LimitNote value={alts[p.url] ?? p.alt} max={PICTURE_ALT_MAX} />
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </fieldset>
            ) : null}

            {proposal.leftOut.length > 0 ? (
              <div className="u-grid u-gap-1">
                <h3 className="u-fs-14 u-m-0">{t('importLeftOut')}</h3>
                <ul className="u-m-0">
                  {proposal.leftOut.map((l) => (
                    <li key={l.kind}>
                      <span>{t(`importLeftOut_${l.kind}`, { n: l.count })}</span>
                      {l.kind !== 'secret' && l.examples.length > 0 ? <span className="u-label-sm"> {t('importLeftOutExamples', { list: l.examples.join(' · ') })}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="action-bar">
              <Button variant="quiet" onClick={() => { setProposal(null); setError(null); }}>{t('importBack')}</Button>
              <Button type="submit" variant="primary" disabled={!canCreate}>{creating ? t('importCreating') : t('importCreate')}</Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
