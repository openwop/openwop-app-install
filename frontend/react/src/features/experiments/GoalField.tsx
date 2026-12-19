/**
 * What a test counts as success. On a page test the name is matched against real
 * conversions (`cms/experimentConversions.ts`), so the known ones are offered; a site's
 * own beacon can name others, so the field stays free text. A funnel step always counts
 * the step being completed, so there the name is only a label.
 */
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

const PAGE_GOALS = [
  ['conversion', 'goalAny'],
  ['form.submitted', 'goalForm'],
  ['commerce.order.paid', 'goalOrder'],
  ['cta.clicked', 'goalCta'],
] as const;

export function GoalField({ label, value, onChange, disabled, surfaceKind }: { label: string; value: string; onChange: (value: string) => void; disabled: boolean; surfaceKind: string }): JSX.Element {
  const { t } = useTranslation('experiments');
  const listId = useId();
  const onPage = surfaceKind === 'cms.page';
  return (
    <>
      <label className="u-grid u-gap-1">
        <span className="u-label-sm">{label}</span>
        <input value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} {...(onPage ? { list: listId } : {})} />
        <span className="u-label-sm muted">{t(onPage ? 'goalHelpPage' : 'goalHelpStep')}</span>
      </label>
      {onPage ? (
        <datalist id={listId}>
          {PAGE_GOALS.map(([name, key]) => <option key={name} value={name}>{t(key)}</option>)}
        </datalist>
      ) : null}
    </>
  );
}
