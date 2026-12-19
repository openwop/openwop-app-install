/**
 * What the server's checker found wrong with one link, in words. The verdict is the
 * server's; this only translates its `param` + `rule` codes. A rule this build does not
 * know falls back to the server's own sentence, so a newer rule is never hidden.
 */
import { useTranslation } from 'react-i18next';
import type { UtmViolation } from '../campaignIntelClient.js';
import { labelValue } from './taggedLink.js';

export function LinkProblems({ link, violations }: { link: string; violations: UtmViolation[] }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const sentence = (v: UtmViolation): string => {
    if (v.param === 'url') return v.rule === 'invalid_url' ? t('utmProblemUrl') : v.message;
    const tag = t(`utmTag_${v.param}`, { defaultValue: v.param });
    const value = labelValue(link, v.param);
    if (v.rule === 'missing') return t('utmProblemMissing', { tag });
    if (v.rule === 'not_allowed') return t('utmProblemNotAllowed', { tag, value });
    if (v.rule === 'case') return t('utmProblemCase', { tag, value });
    return v.message;
  };
  return (
    <ul className="u-m-0 u-fs-13">
      {violations.map((v) => <li key={`${v.param}-${v.rule}`} className="u-break-anywhere">{sentence(v)}</li>)}
    </ul>
  );
}
