/**
 * Credential Card + List for the /keys page (ADR 0131 Phase 4). `/keys` is a
 * per-provider `<DataTable>` operate-surface, so per the canon's scoping rule the
 * table stays the default and the Card is the opt-in Grid presentation ALONGSIDE
 * it. The toggle only changes how a provider's credential LIST renders — the
 * per-provider sections, headers, add-flow, and delete path are untouched.
 *
 * SECURITY: a card shows ONLY what the table column already shows — the
 * `credentialRef` (a label, never a secret) and the session-masked rendering the
 * BE returned. No key value is ever displayed.
 */

import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
import { DataTable, IconButton, type DataColumn } from '../ui/index.js';
import { Button } from '../ui/Button.js';
import { TrashIcon } from '../ui/icons/index.js';

export interface CredentialEntry {
  ref: string;
  providerId: string | null;
  /** Trailing label after `<providerId>:` if present (e.g., "prod"). */
  label: string | null;
  /** Most-recently-stored masked rendering, if added this session. */
  masked?: string;
}

/** Which ref the workspace's chat is bound to, and how to bind another (ADR 0517
 *  correction, 2026-12-16). `onUseForChat` is absent for a member without write
 *  access, so only the indicator renders. */
export interface ChatKeyProps {
  chatRef?: string | null;
  onUseForChat?: (ref: string) => void;
  chatBusy?: boolean;
}

function ChatKeyCell({ entry: e, chatRef, onUseForChat, chatBusy }: { entry: CredentialEntry } & ChatKeyProps): JSX.Element | null {
  const { t } = useTranslation('byok');
  if (chatRef === e.ref) return <span className="chip chip--success">{t('chatKeyInUse')}</span>;
  if (!onUseForChat) return null;
  return (
    <Button size="sm" variant="secondary" aria-label={t('useForChatLabel', { ref: e.ref })} disabled={chatBusy} onClick={() => onUseForChat(e.ref)}>
      {t('useForChat')}
    </Button>
  );
}

export function CredentialCard({ entry: e, onDelete, ...chat }: { entry: CredentialEntry; onDelete?: (ref: string) => void } & ChatKeyProps): JSX.Element {
  const { t } = useTranslation('byok');
  return (
    <div className="surface-card u-flex u-flex-col u-gap-2">
      <div className="u-flex u-items-start u-justify-between u-gap-2">
        <code className="keys-list-item-ref">{e.ref}</code>
        {onDelete ? <IconButton label={t('deleteRefLabel', { ref: e.ref })} icon={<TrashIcon size={15} />} onClick={() => onDelete(e.ref)} /> : null}
      </div>
      {e.masked ? (
        <span className="muted u-fs-12" title={t('maskedRenderingTitle')}>{e.masked}</span>
      ) : (
        <span className="muted u-fs-12">—</span>
      )}
      <ChatKeyCell entry={e} {...chat} />
    </div>
  );
}

/** Renders a provider's credentials as a card grid (Grid) or the sortable
 *  DataTable (List/Table) — the two views of the same rows, sharing the same
 *  ref/masked/delete shape so they never diverge. No `onDelete` (ADR 0779 D7 —
 *  the caller cannot manage keys here) renders no delete control at all. */
export function CredentialList({ list, viewMode, caption, onDelete, empty, chat }: {
  list: CredentialEntry[];
  viewMode: 'grid' | 'list';
  caption: string;
  onDelete?: (ref: string) => void;
  empty: ReactNode;
  /** The chat-key indicator + "Use for chat" action; omitted where a key cannot
   *  back the chat (the unscoped bucket). */
  chat?: ChatKeyProps;
}): JSX.Element {
  const { t } = useTranslation('byok');
  if (viewMode === 'grid') {
    return list.length === 0 ? <>{empty}</> : (
      <div className="card-grid">
        {list.map((e) => <CredentialCard key={e.ref} entry={e} {...(onDelete ? { onDelete } : {})} {...(chat ?? {})} />)}
      </div>
    );
  }
  const columns: DataColumn<CredentialEntry>[] = [
    { key: 'ref', header: t('referenceColumn'), sortValue: (e) => e.ref, render: (e) => <code className="keys-list-item-ref">{e.ref}</code> },
    {
      key: 'masked', header: t('maskedValueColumn'), cellClassName: 'muted',
      render: (e) => e.masked ? <span title={t('maskedRenderingTitle')}>{e.masked}</span> : <span className="muted">—</span>,
    },
    ...(chat ? [{
      key: 'chat', header: t('chatColumn'),
      render: (e: CredentialEntry) => <ChatKeyCell entry={e} {...chat} />,
    }] : []),
    ...(onDelete ? [{
      key: 'actions', header: '', align: 'right' as const, width: '64px',
      render: (e: CredentialEntry) => <IconButton label={t('deleteRefLabel', { ref: e.ref })} icon={<TrashIcon size={15} />} onClick={() => onDelete(e.ref)} />,
    }] : []),
  ];
  return <DataTable columns={columns} rows={list} rowKey={(e) => e.ref} density="compact" caption={caption} initialSort={{ key: 'ref', dir: 'asc' }} empty={empty} />;
}
