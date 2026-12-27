/**
 * ADR 1277 (Campaign Studio FUN-05) — start a funnel from a template, without any AI.
 * The gallery lists seven templates; each card says what the funnel is for, its
 * steps in order, and what it needs before it can go live. Choosing one asks for a
 * name (and, for an opt-in template, the form that captures the lead), then the
 * server creates the step pages as drafts in the reader's language and a draft
 * funnel bound to them, and the caller opens it.
 *
 * The Funnel Architect stays the way to DRAFT a funnel from a campaign brief; this is
 * the way to start one by hand (the CMS PageTemplatePicker shape).
 */
import { useEffect, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { listForms, type FormDef } from '../forms/formsClient.js';
import {
  createFunnelFromTemplate, listFunnelTemplates, FunnelsError,
  type Funnel, type FunnelTemplate, type FunnelTemplateId,
} from './funnelsClient.js';
import { funnelsErrorText } from './funnelsErrors.js';

/** The languages the server has starter copy in; anything else gets English. */
const TEMPLATE_LOCALES = ['en', 'es', 'fr', 'pt-BR'] as const;
export function templateLocale(lang: string | undefined): string {
  if (!lang) return 'en';
  if ((TEMPLATE_LOCALES as readonly string[]).includes(lang)) return lang;
  if (lang.toLowerCase().startsWith('pt')) return 'pt-BR';
  const base = lang.split('-')[0]!;
  return (TEMPLATE_LOCALES as readonly string[]).includes(base) ? base : 'en';
}

export function FunnelTemplatePicker({ orgId, onCreated, onClose }: {
  orgId: string;
  onCreated: (funnel: Funnel) => void;
  onClose: () => void;
}): JSX.Element {
  const { t, i18n } = useTranslation('funnels');
  const locale = templateLocale(i18n.language);
  const [templates, setTemplates] = useState<FunnelTemplate[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [chosen, setChosen] = useState<FunnelTemplate | null>(null);

  useEffect(() => {
    let live = true;
    setFailed(false);
    listFunnelTemplates(orgId, locale).then(
      (next) => { if (live) setTemplates(next); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [orgId, locale, attempt]);

  return (
    <Modal onClose={onClose} label={t('tplTitle')} className="surface-card hire-modal" showClose>
      {chosen ? (
        <TemplateSetup orgId={orgId} locale={locale} template={chosen} onBack={() => setChosen(null)} onCreated={onCreated} />
      ) : (
        <div className="u-grid u-gap-3">
          <h2 className="u-fs-16 u-m-0">{t('tplTitle')}</h2>
          <p className="muted u-fs-13 u-m-0">{t('tplLede')}</p>
          {failed ? (
            <Notice variant="error" announce={t('tplLoadFailed')}>
              {t('tplLoadFailed')}{' '}
              <Button variant="quiet" size="sm" onClick={() => setAttempt((n) => n + 1)}>{t('common:retry')}</Button>
            </Notice>
          ) : !templates ? <p className="muted u-fs-13 u-m-0">{t('tplLoading')}</p> : (
            <ul role="list" className="u-grid u-gap-2 u-m-0 u-p-0 u-list-none">
              {templates.map((tpl) => {
                const name = t(`tplName_${tpl.templateId}`);
                return (
                  <li key={tpl.templateId} className="surface-card u-grid u-gap-1" data-testid="funnel-template-card" data-template={tpl.templateId}>
                    <div className="u-flex u-items-center u-gap-2 u-wrap">
                      <strong className="u-fs-14">{name}</strong>
                      <span className="chip chip--muted">{t('tplStepCount', { count: tpl.steps.length })}</span>
                      <Button variant="secondary" size="sm" className="u-ml-auto" aria-label={t('tplUseAria', { name })} onClick={() => setChosen(tpl)}>{t('tplUse')}</Button>
                    </div>
                    <p className="muted u-fs-13 u-m-0">{t(`tplDesc_${tpl.templateId}`)}</p>
                    <ol className="u-fs-12 muted u-m-0" aria-label={t('tplStepsAria', { name })}>
                      {tpl.steps.map((s, i) => <li key={i}>{s.name}</li>)}
                    </ol>
                    <NeedsLine needs={tpl.needs} />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}

/** What the template needs before it can go live, said up front. */
function NeedsLine({ needs }: { needs: FunnelTemplate['needs'] }): JSX.Element | null {
  const { t } = useTranslation('funnels');
  const parts = [
    needs.form ? t('tplNeedForm') : null,
    needs.webinar ? t('tplNeedWebinar') : null,
    needs.applicationForm ? t('tplNeedApplication') : null,
    needs.products ? t('tplNeedProducts') : null,
  ].filter((x): x is string => !!x);
  if (parts.length === 0) return null;
  return <p className="u-fs-12 u-m-0">{t('tplNeeds', { list: parts.join(' · ') })}</p>;
}

function TemplateSetup({ orgId, locale, template, onBack, onCreated }: {
  orgId: string;
  locale: string;
  template: FunnelTemplate;
  onBack: () => void;
  onCreated: (funnel: Funnel) => void;
}): JSX.Element {
  const { t } = useTranslation('funnels');
  const templateName = t(`tplName_${template.templateId}`);
  const [name, setName] = useState(templateName);
  const [forms, setForms] = useState<FormDef[] | null>(null);
  const [formsFailed, setFormsFailed] = useState(false);
  const [formId, setFormId] = useState('');
  const [applicationFormId, setApplicationFormId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wantsForms = template.needs.form || template.needs.applicationForm;

  useEffect(() => {
    if (!wantsForms) return;
    let live = true;
    listForms(orgId).then(
      (next) => { if (live) setForms(next); },
      () => { if (live) setFormsFailed(true); },
    );
    return () => { live = false; };
  }, [orgId, wantsForms]);

  const missingForm = template.needs.form && !formId;
  const submit = async (): Promise<void> => {
    if (!name.trim() || missingForm) return;
    setBusy(true);
    setError(null);
    try {
      const funnel = await createFunnelFromTemplate(orgId, {
        templateId: template.templateId as FunnelTemplateId, name: name.trim(), locale,
        ...(formId ? { formId } : {}), ...(applicationFormId ? { applicationFormId } : {}),
      });
      onCreated(funnel);
    } catch (e) {
      // The form went away (or moved) since the list was read: say so in the reader's language.
      setError(e instanceof FunnelsError && (e.reason === 'form_not_found' || e.reason === 'form_required') ? t('tplErrForm') : funnelsErrorText(e, t, 'tplCreateFailed'));
      setBusy(false);
    }
  };

  return (
    <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h2 className="u-fs-16 u-m-0">{t('tplSetupTitle', { name: templateName })}</h2>
      <p className="muted u-fs-13 u-m-0">{t('tplSetupLede')}</p>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      <label className="u-grid u-gap-1">
        <span className="u-label-sm">{t('fieldName')}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
      </label>
      {wantsForms && formsFailed ? <Notice variant="warning" announce={t('tplFormsFailed')}>{t('tplFormsFailed')}</Notice> : null}
      {template.needs.form ? (
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('tplFormLabel')}</span>
          <select value={formId} onChange={(e) => setFormId(e.target.value)} required disabled={!forms}>
            <option value="">{forms === null && !formsFailed ? t('tplFormsLoading') : t('tplFormChoose')}</option>
            {(forms ?? []).map((f) => <option key={f.formId} value={f.formId}>{f.title}</option>)}
          </select>
          {forms && forms.length === 0 ? <span className="u-fs-12 muted">{t('tplNoForms')}</span> : null}
        </label>
      ) : null}
      {template.needs.applicationForm ? (
        <label className="u-grid u-gap-1">
          <span className="u-label-sm">{t('tplApplicationLabel')}</span>
          <select value={applicationFormId} onChange={(e) => setApplicationFormId(e.target.value)} disabled={!forms}>
            <option value="">{t('tplApplicationLater')}</option>
            {(forms ?? []).map((f) => <option key={f.formId} value={f.formId}>{f.title}</option>)}
          </select>
        </label>
      ) : null}
      {template.needs.webinar || template.needs.products ? <p className="u-fs-12 muted u-m-0">{t('tplBindLater')}</p> : null}
      <div className="u-flex u-gap-2">
        <Button variant="quiet" type="button" onClick={onBack} disabled={busy}>{t('tplBack')}</Button>
        <Button variant="primary" type="submit" className="u-ml-auto" disabled={busy || !name.trim() || missingForm}>{busy ? t('tplCreating') : t('tplCreate')}</Button>
      </div>
    </form>
  );
}
