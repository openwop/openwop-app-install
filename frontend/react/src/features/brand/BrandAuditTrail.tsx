/**
 * Campaign Studio BRD-12 (part) — the brand's change history, readable.
 *
 * The history used to print each change as raw JSON beside the acting user's id.
 * Here each entry names the person (from the client's members; an erased or
 * unknown account is said to be that, a member list that could not be read
 * gives "name unavailable", and no id is shown) and each change is
 * put in words: what was added to or removed from a list of phrases, what a
 * value went from and to, and how many entries a list of rules had before and
 * after. Twenty entries show at a time, with a button for the next twenty.
 *
 * `describeChange` is pure and exported for its tests. Nested keys are shown as
 * spaced words taken from the stored key; they are not translated.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { formatDateTime } from '../../i18n/format.js';
import type { BrandAuditRow } from './brandClient.js';

const PAGE = 20;
/** The top-level fields the server records, each with its own label. */
const FIELD_LABEL: Record<string, string> = {
  name: 'auditField_name', keyPhrases: 'auditField_keyPhrases', channelVoiceRules: 'auditField_channelVoiceRules',
  governance: 'auditField_governance', positioning: 'auditField_positioning', voiceProfile: 'auditField_voiceProfile',
  identity: 'auditField_identity', creativeLocks: 'auditField_creativeLocks', parentBrandId: 'auditField_parentBrandId',
  workspaceIdentity: 'auditField_identity',
};

export type ChangeLine =
  | { kind: 'value'; path: string[]; from: string | null; to: string | null }
  | { kind: 'list'; path: string[]; added: string[]; removed: string[] }
  | { kind: 'count'; path: string[]; from: number; to: number };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const absent = (v: unknown): boolean => v === undefined || v === null || v === '';
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** A scalar as shown: quoted JSON, so "full" and 4 and true read as stored. Null = nothing set. */
const shown = (v: unknown): string | null => (absent(v) ? null : JSON.stringify(v));

/** One recorded change, as lines a person can read. Never empty for a real change. */
export function describeChange(from: unknown, to: unknown, path: string[] = [], depth = 0): ChangeLine[] {
  if (same(from, to)) return [];
  // Lists of phrases: say what came and went.
  if ((isStrings(from) || absent(from)) && (isStrings(to) || absent(to)) && (isStrings(from) || isStrings(to))) {
    const before = isStrings(from) ? from : [];
    const after = isStrings(to) ? to : [];
    const added = after.filter((x) => !before.includes(x));
    const removed = before.filter((x) => !after.includes(x));
    // The same phrases in another order is still a change; say the count.
    return added.length || removed.length ? [{ kind: 'list', path, added, removed }] : [{ kind: 'count', path, from: before.length, to: after.length }];
  }
  // Lists of anything else (channel rules, locks): the counts.
  if (Array.isArray(from) || Array.isArray(to)) {
    return [{ kind: 'count', path, from: Array.isArray(from) ? from.length : 0, to: Array.isArray(to) ? to.length : 0 }];
  }
  // Objects: one line per key that differs, two levels down at most.
  if ((isRecord(from) || absent(from)) && (isRecord(to) || absent(to)) && (isRecord(from) || isRecord(to)) && depth < 2) {
    const a = isRecord(from) ? from : {};
    const b = isRecord(to) ? to : {};
    const lines: ChangeLine[] = [];
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) lines.push(...describeChange(a[key], b[key], [...path, key], depth + 1));
    if (lines.length > 0) return lines;
  }
  return [{ kind: 'value', path, from: shown(from), to: shown(to) }];
}

/** `bannedPhrases` → "banned phrases". */
const words = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();

export function BrandAuditTrail({ rows, memberNames }: { rows: BrandAuditRow[]; memberNames: ReadonlyMap<string, string> | null }): JSX.Element {
  const { t } = useTranslation('brand');
  const [count, setCount] = useState(PAGE);
  const who = (actor: string): string => {
    if (actor.includes('[erased]')) return t('auditActorErased');
    // No member list (still loading, or the read failed): the name is unknown, not "gone".
    if (!memberNames) return t('auditActorUnavailable');
    return memberNames.get(actor) ?? t('auditActorUnknown');
  };
  const line = (l: ChangeLine): string => {
    if (l.kind === 'list') {
      const parts: string[] = [];
      if (l.added.length) parts.push(t('auditAdded', { items: l.added.map((x) => `"${x}"`).join(', ') }));
      if (l.removed.length) parts.push(t('auditRemoved', { items: l.removed.map((x) => `"${x}"`).join(', ') }));
      return parts.join('; ');
    }
    if (l.kind === 'count') return t('auditCount', { from: l.from, to: l.to });
    return `${l.from ?? t('auditNothing')} → ${l.to ?? t('auditNothing')}`;
  };
  return (
    <>
      {rows.slice(0, count).map((row) => (
        <div key={row.auditId} className="u-fs-13" data-testid="brand-audit-row">
          <span className="muted">{formatDateTime(row.changedAt)}</span> · <span className="u-fw-600">{who(row.actor)}</span>
          <ul className="u-m-0 u-pl-3">
            {row.changes.flatMap((c) => {
              const label = FIELD_LABEL[c.field];
              return describeChange(c.from, c.to).map((l, i) => (
                <li key={`${c.field}:${l.path.join('.')}:${i}`}>
                  {label ? <span className="u-fw-600">{t(label)}</span> : <code>{c.field}</code>}
                  {l.path.length > 0 ? <> ({l.path.map(words).join(', ')})</> : null}
                  {': '}{line(l)}
                </li>
              ));
            })}
          </ul>
        </div>
      ))}
      {rows.length > count ? (
        <div><Button type="button" variant="quiet" size="sm" onClick={() => setCount((n) => n + PAGE)}>{t('auditShowMore', { count: Math.min(PAGE, rows.length - count) })}</Button></div>
      ) : null}
    </>
  );
}
