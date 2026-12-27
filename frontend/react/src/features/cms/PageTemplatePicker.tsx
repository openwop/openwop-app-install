/**
 * Campaign Studio PAG-06 — start a page from a template. The library is read when
 * this opens, filtered by goal and industry in the browser (it is a short, static
 * list), and each card previews the template as its ordered sections. "Use this
 * template" hands the template to the page, which creates a DRAFT from it.
 *
 * The copy in a template is placeholder text in square brackets, in English.
 */
import { useEffect, useMemo, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { listPageTemplates, type PageTemplate, type PageTemplateLibrary } from './cmsClient.js';
import { SectionSketch } from './SectionSketch.js';
import './cmsEditor.css';

export function PageTemplatePicker({ orgId, busy, onUse, onClose }: {
  orgId: string;
  busy: boolean;
  onUse: (template: PageTemplate) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const [lib, setLib] = useState<PageTemplateLibrary | null>(null);
  const [failed, setFailed] = useState(false);
  const [goal, setGoal] = useState('');
  const [industry, setIndustry] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setFailed(false);
    listPageTemplates(orgId).then(
      (next) => { if (live) setLib(next); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [orgId, attempt]);

  const shown = useMemo(
    () => (lib?.templates ?? []).filter((tpl) => (!goal || tpl.goal === goal) && (!industry || tpl.industry === industry)),
    [lib, goal, industry],
  );

  return (
    <Modal onClose={onClose} label={t('templatesTitle')} className="surface-card hire-modal cms-picker" showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{t('templatesTitle')}</h2>
        <p className="muted u-fs-13 u-m-0">{t('templatesLede')}</p>
        {failed ? (
          <Notice variant="error" announce={t('templatesLoadFailed')}>
            {t('templatesLoadFailed')} <Button variant="quiet" size="sm" onClick={() => setAttempt((n) => n + 1)}>{t('templatesRetry')}</Button>
          </Notice>
        ) : !lib ? <p className="muted u-fs-13 u-m-0">{t('templatesLoading')}</p> : (
          <>
            <div className="u-flex u-gap-2 u-wrap">
              <label className="u-grid u-gap-1"><span className="u-label-sm">{t('templatesGoal')}</span>
                <select value={goal} onChange={(e) => setGoal(e.target.value)}>
                  <option value="">{t('templatesAny')}</option>
                  {lib.goals.map((g) => <option key={g} value={g}>{t(`templatesGoal_${g}`, { defaultValue: g })}</option>)}
                </select>
              </label>
              <label className="u-grid u-gap-1"><span className="u-label-sm">{t('templatesIndustry')}</span>
                <select value={industry} onChange={(e) => setIndustry(e.target.value)}>
                  <option value="">{t('templatesAny')}</option>
                  {lib.industries.map((i) => <option key={i} value={i}>{t(`templatesIndustry_${i}`, { defaultValue: i })}</option>)}
                </select>
              </label>
            </div>
            {shown.length === 0 ? <p className="u-label-sm u-m-0" data-testid="templates-none">{t('templatesNone')}</p> : (
              <ul role="list" className="u-grid u-gap-2 u-m-0 u-p-0 u-list-none">
                {shown.map((tpl) => (
                  <li key={tpl.templateId} className="surface-card u-grid u-gap-1" data-testid="template-card" data-template={tpl.templateId}>
                    <div className="u-flex u-items-center u-gap-2 u-wrap">
                      <strong className="u-fs-14">{tpl.name}</strong>
                      <span className="chip">{t(`templatesGoal_${tpl.goal}`, { defaultValue: tpl.goal })}</span>
                      <span className="chip chip--muted">{t(`templatesIndustry_${tpl.industry}`, { defaultValue: tpl.industry })}</span>
                      <Button variant="secondary" size="sm" className="u-ml-auto" disabled={busy} aria-label={t('templatesUseAria', { name: tpl.name })} onClick={() => onUse(tpl)}>{t('templatesUse')}</Button>
                    </div>
                    <p className="muted u-fs-13 u-m-0">{tpl.description}</p>
                    <div className="cms-tpl-strip" aria-hidden="true">{tpl.sections.map((s, i) => <SectionSketch key={i} type={s.type} />)}</div>
                    <ol className="u-fs-12 muted u-m-0" aria-label={t('templatesSectionsAria', { name: tpl.name })}>
                      {tpl.sections.map((s, i) => (
                        <li key={i}>{t(`sectionType_${s.type}`, { defaultValue: s.type })}{typeof s.data.heading === 'string' && s.data.heading ? `: ${s.data.heading}` : ''}</li>
                      ))}
                    </ol>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
