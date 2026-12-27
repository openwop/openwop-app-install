/**
 * One brand at a glance (ADR 1267 look; the Campaign Studio "Brand" board).
 *
 * A read of the brand the page already loaded: Voice (with what to say and what
 * never to say), Rules by channel and persona, Looks (the visual-rule colours)
 * and Checks (the governance settings). Nothing here writes. Each card's action
 * opens the existing editor or dialog, which keep their own saves and their own
 * authority checks.
 */
import { useId, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { TableScroll } from '../../ui/DataTable.js';
import type { Brand } from './brandClient.js';

type TFn = ReturnType<typeof useTranslation>['t'];

/** Chips shown per kind before the rest fold into "+N more". */
const CHIP_LIMIT = 6;

const unique = (xs: readonly string[]): string[] => [...new Set(xs.map((x) => x.trim()).filter((x) => x.length > 0))];

function PhraseChips({ say, never, t }: { say: string[]; never: string[]; t: TFn }): JSX.Element | null {
  if (say.length === 0 && never.length === 0) return null;
  const more = Math.max(0, say.length - CHIP_LIMIT) + Math.max(0, never.length - CHIP_LIMIT);
  return (
    <ul className="brand-summary__chips u-list-none u-m-0 u-p-0">
      {say.slice(0, CHIP_LIMIT).map((p) => <li key={`say-${p}`} className="chip chip--success">{t('summarySay', { phrase: p })}</li>)}
      {never.slice(0, CHIP_LIMIT).map((p) => <li key={`never-${p}`} className="chip chip--danger">{t('summaryNever', { phrase: p })}</li>)}
      {more > 0 ? <li className="chip chip--muted">{t('summaryMore', { count: more })}</li> : null}
    </ul>
  );
}

export function BrandSummary({ brand, onEdit, onVisualRules, onCheck, onImport }: {
  brand: Brand;
  onEdit: () => void;
  onVisualRules: () => void;
  onCheck: () => void;
  onImport: () => void;
}): JSX.Element {
  const { t } = useTranslation('brand');
  const headingId = useId();
  const voice = brand.voiceProfile.voice.trim();
  const say = unique(brand.voiceProfile.samplePhrases);
  const never = unique([...brand.voiceProfile.avoidPhrases, ...brand.keyPhrases.bannedPhrases]);
  const locks = brand.creativeLocks;
  const colours = unique([...(locks?.backgroundColours ?? []), ...(locks?.textColours ?? [])]);
  const fonts = unique(locks?.fonts ?? []);
  const rules = brand.channelVoiceRules;
  const publish = brand.governance.compliance?.blockPublish ?? 'off';

  return (
    <section className="brand-summary" aria-labelledby={headingId}>
      <div className="brand-summary__head">
        <div className="brand-summary__title">
          <h2 id={headingId} className="u-m-0">{brand.name}</h2>
          {brand.description ? <p className="u-m-0 u-text-muted">{brand.description}</p> : null}
        </div>
        <div className="brand-summary__actions">
          <Button variant="secondary" size="sm" onClick={onImport}>{t('importOpen')}</Button>
          <Button variant="secondary" size="sm" onClick={onCheck}>{t('checkOpen')}</Button>
          <Button variant="primary" size="sm" onClick={onEdit}>{t('summaryEdit')}</Button>
        </div>
      </div>

      <div className="brand-summary__grid">
        <div className="brand-summary__col">
          <section className="surface-card brand-summary__card" aria-label={t('fieldVoice')}>
            <h3 className="brand-summary__card-title">{t('fieldVoice')}</h3>
            {voice
              ? <p className="brand-summary__voice">{voice}</p>
              : <p className="u-m-0 u-text-muted">{t('summaryNoVoice')}</p>}
            <PhraseChips say={say} never={never} t={t} />
          </section>

          <section className="surface-card brand-summary__card" aria-label={t('summaryRulesTitle')}>
            <h3 className="brand-summary__card-title">{t('summaryRulesTitle')}</h3>
            {rules.length === 0 ? (
              <p className="u-m-0 u-text-muted">{t('summaryNoRules')}</p>
            ) : (
              <TableScroll label={t('summaryRulesTitle')}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('summaryWhere')}</th>
                      <th scope="col">{t('fieldTone')}</th>
                      <th scope="col">{t('summaryLength')}</th>
                      <th scope="col">{t('summaryNeverCol')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rules.map((r) => (
                      <tr key={`${r.channel}-${r.personaId ?? ''}`}>
                        <th scope="row">
                          {t(`channel_${r.channel}`)}
                          {r.personaId ? <span className="u-text-muted"> · {t('summaryPersonaRule')}</span> : null}
                        </th>
                        <td>{r.tone || '—'}</td>
                        <td>{r.maxLength ? t('summaryUpTo', { count: r.maxLength }) : '—'}</td>
                        <td>{r.avoidPhrases.length > 0 ? r.avoidPhrases.join(', ') : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            )}
          </section>
        </div>

        <div className="brand-summary__col">
          <section className="surface-card brand-summary__card" aria-label={t('summaryLooksTitle')}>
            <h3 className="brand-summary__card-title">{t('summaryLooksTitle')}</h3>
            {colours.length > 0 ? (
              <ul className="brand-summary__swatches u-list-none u-m-0 u-p-0">
                {colours.map((c) => (
                  <li key={c} className="brand-summary__swatch" style={{ '--brand-swatch': c } as CSSProperties}>
                    <span className="sr-only">{c}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="u-m-0 u-text-muted">{t('summaryNoLooks')}</p>}
            {fonts.length > 0 ? <p className="u-m-0 u-fs-13 u-text-muted">{t('summaryFonts', { fonts: fonts.join(', ') })}</p> : null}
            <div><Button variant="secondary" size="sm" onClick={onVisualRules}>{t('visualOpen')}</Button></div>
          </section>

          <section className="surface-card brand-summary__card" aria-label={t('summaryChecksTitle')}>
            <h3 className="brand-summary__card-title">{t('summaryChecksTitle')}</h3>
            <dl className="brand-summary__checks u-m-0">
              <div>
                <dt>{t('summaryApproval')}</dt>
                <dd>{brand.governance.requireApproval ? t('governanceApprovalOn') : t('governanceApprovalOff')}</dd>
              </div>
              <div>
                <dt>{t('summaryPublish')}</dt>
                <dd>{t(`governancePublish_${publish}`, { threshold: brand.governance.compliance?.blockThreshold ?? 0 })}</dd>
              </div>
              <div>
                <dt>{t('summaryWhoEdits')}</dt>
                <dd>{t(`lock_${brand.governance.lockLevel}`)}</dd>
              </div>
            </dl>
          </section>
        </div>
      </div>
    </section>
  );
}
