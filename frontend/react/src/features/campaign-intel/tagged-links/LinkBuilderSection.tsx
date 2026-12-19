/**
 * Build a tagged link: a destination plus its labels, checked by the server before it
 * can be copied.
 *
 * The Copy button follows the check of THIS exact link: off while it runs, "Copy
 * anyway" when it found problems, "Copy without checking" when the check itself
 * failed. So nobody copies a link believing it passed when it did not.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../../ui/Button.js';
import { TextField } from '../../../ui/Field.js';
import { InlineState } from '../../../ui/InlineState.js';
import { Notice } from '../../../ui/Notice.js';
import { CheckIcon } from '../../../ui/icons/index.js';
import { copyToClipboard } from '../../../ui/copyToClipboard.js';
import { UTM_LINT_MAX_LENGTH, lintUtmLinks, type UtmPolicy, type UtmViolation } from '../campaignIntelClient.js';
import { LINK_FIELDS, NO_TAGS, buildTaggedLink, destinationProblem, paramOf, type LinkField, type LinkTags } from './taggedLink.js';
import { LinkProblems } from './LinkProblems.js';

const CHECK_DELAY_MS = 400;

type Check = { link: string } & ({ status: 'checking' | 'failed' } | { status: 'done'; violations: UtmViolation[] });

export function LinkBuilderSection({ orgId, policy, rulesVersion }: {
  orgId: string;
  /** Only for suggestions and "required" marks; null while unread. The check never depends on it. */
  policy: UtmPolicy | null;
  /** Re-checks the link when the rules change. */
  rulesVersion: number | null;
}): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const { t: tc } = useTranslation('common');
  const listId = useId();
  const [destination, setDestination] = useState('');
  // An address half typed is not a mistake yet: judge it once the field was left.
  const [destinationLeft, setDestinationLeft] = useState(false);
  const [tags, setTags] = useState<LinkTags>(NO_TAGS);
  const [check, setCheck] = useState<Check | null>(null);
  const [attempt, setAttempt] = useState(0);

  const problem = destinationProblem(destination);
  const built = useMemo(() => (problem === null ? buildTaggedLink(destination, tags) : null), [problem, destination, tags]);
  const tooLong = built !== null && built.url.length > UTM_LINT_MAX_LENGTH;
  const link = built !== null && !tooLong ? built.url : null;

  useEffect(() => {
    if (link === null) { setCheck(null); return undefined; }
    let live = true;
    setCheck({ link, status: 'checking' });
    const timer = setTimeout(() => {
      lintUtmLinks(orgId, [link])
        .then((r) => {
          const verdict = r.results[0];
          if (live) setCheck(verdict ? { link, status: 'done', violations: verdict.violations } : { link, status: 'failed' });
        })
        .catch(() => { if (live) setCheck({ link, status: 'failed' }); });
    }, CHECK_DELAY_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [orgId, link, rulesVersion, attempt]);

  // A verdict counts only for the link on screen.
  const current = check !== null && check.link === link ? check : null;
  const problems = current?.status === 'done' ? current.violations : [];
  const copyLabel = current?.status === 'failed' ? t('utmCopyUnchecked') : problems.length > 0 ? t('utmCopyAnyway') : t('utmCopy');

  const fields = LINK_FIELDS.filter((f) => f !== 'id' || policy?.required.includes('utm_id') === true);
  const suggestions = (f: LinkField): string[] => (f === 'source' ? policy?.sources ?? [] : f === 'medium' ? policy?.mediums ?? [] : []);
  const destinationError = tooLong ? t('utmTooLong')
    : !destinationLeft ? undefined
      : problem === 'scheme' ? t('utmDestinationScheme')
        : problem === 'invalid' ? t('utmDestinationInvalid') : undefined;

  return (
    <section className="surface-card u-mb-4" aria-labelledby="utm-build-title">
      <h2 id="utm-build-title" className="u-mt-0 u-fs-15">{t('utmBuildTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('utmBuildLede')}</p>
      <TextField label={t('utmDestination')} help={t('utmDestinationHelp')} error={destinationError} required type="url" inputMode="url"
        placeholder="https://example.com/offer" value={destination} onChange={(e) => setDestination(e.target.value)} onBlur={() => setDestinationLeft(true)} />
      <div className="u-grid-2 u-mt-3">
        {fields.map((f) => {
          const options = suggestions(f);
          return (
            <div key={f}>
              <TextField label={t(`utmTag_${paramOf(f)}`)} help={t(`utmHelp_${f}`)} required={policy?.required.includes(paramOf(f)) === true}
                value={tags[f]} onChange={(e) => setTags((cur) => ({ ...cur, [f]: e.target.value }))} autoComplete="off"
                {...(options.length > 0 ? { list: `${listId}-${f}` } : {})} />
              {options.length > 0 ? <datalist id={`${listId}-${f}`}>{options.map((o) => <option key={o} value={o} />)}</datalist> : null}
            </div>
          );
        })}
      </div>

      {built !== null && built.kept.length > 0 ? (
        <div className="u-mt-3">
          <Notice variant="info" announce={t('utmKeptIntro')}>{t('utmKeptIntro')}</Notice>
          <ul className="u-m-0 u-fs-13">
            {built.kept.map((k) => (
              <li key={k.field} className="u-break-anywhere">
                {k.value ? t('utmKeptItem', { tag: t(`utmTag_${paramOf(k.field)}`), value: k.value }) : t('utmKeptBlank', { tag: t(`utmTag_${paramOf(k.field)}`) })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {link !== null ? (
        <div className="u-grid u-gap-2 u-mt-3">
          <TextField label={t('utmResult')} readOnly value={link} onFocus={(e) => e.target.select()} />
          {current === null || current.status === 'checking' ? <InlineState kind="loading" message={t('utmChecking')} /> : null}
          {current?.status === 'failed' ? (
            <InlineState kind="failed" message={t('utmCheckFailed')} announce={t('utmCheckFailed')} announcePolite
              action={<Button size="sm" onClick={() => setAttempt((n) => n + 1)}>{tc('retry')}</Button>} />
          ) : null}
          {current?.status === 'done' && problems.length === 0 ? (
            <p className="u-m-0"><span className="chip chip--success"><CheckIcon size={12} /> {t('utmPasses')}</span></p>
          ) : null}
          {problems.length > 0 ? (
            <>
              <Notice variant="warning" announce={t('utmProblems', { count: problems.length })}>{t('utmProblems', { count: problems.length })}</Notice>
              <LinkProblems link={link} violations={problems} />
            </>
          ) : null}
          <div className="action-bar">
            <Button variant="primary" size="sm" disabled={current === null || current.status === 'checking'}
              onClick={() => { void copyToClipboard(link, t('utmCopied')); }}>{copyLabel}</Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
