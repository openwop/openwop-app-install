/**
 * Campaign Studio GEN-10 (part) — the angle by format matrix: which hook formats
 * each ad angle has a hook written in, which of those a person has marked tested
 * in the hook bank, and where there is nothing at all (a gap).
 *
 * Everything here is counted from data the workspace already has: an angle's own
 * hook variants, and the organization's hook bank rows that point at the angle.
 * Nothing is generated and nothing is scored.
 *
 *   written  — the angle's hook variants in that format;
 *   tested   — bank hooks tied to the angle, in that format, marked tested;
 *   retired  — the same, retired;
 *   gap      — nothing written, and no bank hook that is still in use.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listAngles, listHooks, type AdAngle, type Hook } from './campaignBriefClient.js';
import { TableScroll } from '../../ui/DataTable.js';

export interface MatrixCell { written: number; tested: number; retired: number; gap: boolean }
export interface AngleMatrixData {
  /** Format labels as first written, most used first. */
  formats: string[];
  rows: Array<{ angle: AdAngle; cells: MatrixCell[] }>;
  gaps: number;
  pairs: number;
}

/** Formats are free text: "Question", "question " and "QUESTION" are one column. */
export const formatKey = (raw: string): string => raw.trim().toLowerCase() || 'unspecified';

export function angleMatrix(angles: ReadonlyArray<AdAngle>, hooks: ReadonlyArray<Hook>): AngleMatrixData {
  const ids = new Set(angles.map((a) => a.id));
  const tied = hooks.filter((h) => h.angleId !== undefined && ids.has(h.angleId));
  const label = new Map<string, string>();
  const used = new Map<string, number>();
  const see = (raw: string, weight: number): void => {
    const k = formatKey(raw);
    if (!label.has(k)) label.set(k, raw.trim() || 'unspecified');
    used.set(k, (used.get(k) ?? 0) + weight);
  };
  for (const a of angles) for (const v of a.hookVariants) see(v.format, 1);
  for (const h of tied) see(h.format, 0);
  const keys = [...label.keys()].sort((x, y) => (used.get(y)! - used.get(x)!) || label.get(x)!.localeCompare(label.get(y)!));

  let gaps = 0;
  const rows = angles.map((angle) => ({
    angle,
    cells: keys.map((k): MatrixCell => {
      const written = angle.hookVariants.filter((v) => formatKey(v.format) === k).length;
      const bank = tied.filter((h) => h.angleId === angle.id && formatKey(h.format) === k);
      const tested = bank.filter((h) => h.status === 'tested').length;
      const retired = bank.filter((h) => h.status === 'retired').length;
      const rejected = bank.filter((h) => h.status === 'rejected').length;
      const gap = written === 0 && bank.length === retired + rejected; // neither can be used
      if (gap) gaps += 1;
      return { written, tested, retired, gap };
    }),
  }));
  return { formats: keys.map((k) => label.get(k)!), rows, gaps, pairs: rows.length * keys.length };
}

export function AngleMatrix({ angles, hooks, bankUnread = false }: { angles: ReadonlyArray<AdAngle>; hooks: ReadonlyArray<Hook>; bankUnread?: boolean }): JSX.Element | null {
  const { t } = useTranslation('campaign-brief');
  const m = angleMatrix(angles, hooks);
  if (m.rows.length === 0 || m.formats.length === 0) return null;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="angle-matrix-heading" data-testid="angle-matrix">
      <h3 id="angle-matrix-heading" className="u-mt-0">{t('matrixTitle')}</h3>
      <p className="u-label-sm u-mt-0" data-testid="angle-matrix-summary">
        {m.gaps === 0 ? t('matrixNoGaps') : t('matrixGaps', { count: m.gaps, pairs: m.pairs })}
      </p>
      {bankUnread ? <p className="u-label-sm muted u-mt-0" data-testid="angle-matrix-bank-unread">{t('matrixBankUnread')}</p> : null}
      <TableScroll label={t('matrixCaption')}>
        <table className="data-table">
          <caption className="visually-hidden">{t('matrixCaption')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('matrixAngle')}</th>
              {m.formats.map((f) => <th key={f} scope="col">{f}</th>)}
            </tr>
          </thead>
          <tbody>
            {m.rows.map((r) => (
              <tr key={r.angle.id}>
                <th scope="row" className="u-text-left">{r.angle.claim} <span className="chip chip--accent">{r.angle.positioningLens}</span></th>
                {r.cells.map((c, i) => (
                  <td key={m.formats[i]} data-gap={c.gap || undefined}>
                    {c.gap ? <span className="chip chip--warning">{t('matrixGap')}</span> : (
                      <>
                        {c.written > 0 ? <span>{t('matrixWritten', { count: c.written })}</span> : <span className="muted">{t('matrixBankOnly')}</span>}
                        {c.tested > 0 ? <> <span className="chip chip--success">{t('matrixTested', { count: c.tested })}</span></> : null}
                      </>
                    )}
                    {c.retired > 0 ? <> <span className="chip chip--muted">{t('matrixRetired', { count: c.retired })}</span></> : null}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
    </section>
  );
}

/** Reads the brief's angles and the organization's hook bank. A failed angle read
 *  shows nothing (the angle list above reports it); a failed bank read still shows
 *  what is written and says tested hooks could not be read. */
export function AngleMatrixSection({ briefId, orgId, refreshKey = 0 }: { briefId: string; orgId: string; refreshKey?: number }): JSX.Element | null {
  const [state, setState] = useState<{ angles: AdAngle[]; hooks: Hook[]; bankUnread: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      let angles: AdAngle[];
      try { angles = await listAngles(briefId); } catch { if (live) setState(null); return; }
      let hooks: Hook[] = []; let bankUnread = false;
      try { hooks = await listHooks(orgId); } catch { bankUnread = true; }
      if (live) setState({ angles, hooks, bankUnread });
    })();
    return () => { live = false; };
  }, [briefId, orgId, refreshKey]);
  return state ? <AngleMatrix angles={state.angles} hooks={state.hooks} bankUnread={state.bankUnread} /> : null;
}
