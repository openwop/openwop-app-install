/**
 * One persona as the Campaign Studio "Personas" board draws it (ADR 1267 look): who
 * they are, then what they worry about, how they push back, what they need to see and
 * how they say it, each the first line the persona has saved. A read of the row the
 * page already loaded; the name opens the editor, as the list row did.
 */
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { TrashIcon } from '../../ui/icons/index.js';
import type { Persona } from './campaignBriefClient.js';

const ROWS = [
  ['personaWorries', (p: Persona) => p.painPoints],
  ['personaPushesBack', (p: Persona) => p.objections],
  ['personaNeedsToSee', (p: Persona) => p.proofNeeds ?? []],
  ['personaSaysItLike', (p: Persona) => p.language ?? []],
] as const;

export function PersonaCard({ persona, onOpen, onDelete }: { persona: Persona; onOpen: () => void; onDelete: () => void }): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  const rows = ROWS.map(([key, pick]) => [key, pick(persona).find((x) => x.trim().length > 0)?.trim()] as const).filter(([, v]) => v);
  return (
    <li className="surface-card persona-card">
      <div className="persona-card__head">
        <span className="persona-card__mark" aria-hidden="true">{persona.name.trim().charAt(0).toUpperCase() || '?'}</span>
        <button type="button" className="persona-card__name" onClick={onOpen}>
          <span className="u-fw-600">{persona.name}</span>
          {persona.role ? <span className="muted u-fs-13">{persona.role}</span> : null}
        </button>
        <span className="chip chip--muted">{t(`buyerStage_${persona.buyerStage}`)}</span>
      </div>
      {rows.length > 0 ? (
        <dl className="persona-card__rows u-m-0">
          {rows.map(([key, value]) => (
            <div key={key}>
              <dt>{t(key)}</dt>
              <dd>{key === 'personaPushesBack' || key === 'personaSaysItLike' ? t('personaQuoted', { text: value }) : value}</dd>
            </div>
          ))}
        </dl>
      ) : <p className="u-m-0 muted u-fs-13">{t('personaNothingYet')}</p>}
      <div className="persona-card__actions">
        <Button variant="secondary" size="sm" onClick={onOpen}>{t('personaEdit')}</Button>
        <Button variant="quiet" size="sm" aria-label={t('common:delete')} onClick={onDelete}><TrashIcon size={15} /></Button>
      </div>
    </li>
  );
}
