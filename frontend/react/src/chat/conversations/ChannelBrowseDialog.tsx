/**
 * Browse-and-join public channels (ADR 0154 FU-4) — chat CHROME launched from the
 * Channels rail "browse" affordance. Restores public-channel discovery the retired
 * page provided: the rail only shows channels you're a member of, so this lists
 * every PUBLIC channel (+ your private memberships) and lets you self-join one.
 * Composes the shared Modal + channelsClient.
 */
import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StateCard } from '../../ui/StateCard.js';
import { Modal } from '../../ui/Modal.js';
import { HashIcon } from '../../ui/icons/index.js';
import { listJoinableChannels, joinChannel, type ChannelListEntry } from '../../client/channelsClient.js';
import { formatRelativeTime } from '../../i18n/format.js';

interface Props {
  onClose: () => void;
  /** Open a channel the viewer is already in. */
  onOpen: (channelId: string) => void;
  /** A channel the viewer just joined — the surface refreshes its list + opens it. */
  onJoined: (channelId: string) => void;
}

export function ChannelBrowseDialog({ onClose, onOpen, onJoined }: Props): JSX.Element {
  const { t } = useTranslation(['chat', 'chatChannels']);
  const [rows, setRows] = useState<ChannelListEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try { setRows(await listJoinableChannels()); }
    catch { setError(t('chatChannels:manageError')); setRows([]); }
  }, [t]);
  useEffect(() => { void load(); }, [load]);

  const onJoin = (id: string): void => {
    setBusy(true);
    setError(null);
    void (async () => {
      try { await joinChannel(id); onJoined(id); onClose(); }
      catch { setError(t('chatChannels:joinChannelError')); setBusy(false); }
    })();
  };

  return (
    <Modal onClose={onClose} label={t('chatChannels:browseChannelsTitle')} showClose loading={rows === null} {...(error ? { error } : {})}>
      <h2 className="u-mt-0 u-fs-16">{t('chatChannels:browseChannelsTitle')}</h2>
      {rows && rows.length === 0 ? (
        <StateCard title={t('chatChannels:noPublicChannels')} body={t('chatChannels:noPublicChannelsBody')} />
      ) : (
        <ul className="u-list-none u-m-0 u-p-0">
          {(rows ?? []).map((r) => (
            <li key={r.conversationId} className="u-flex u-items-center u-justify-between u-gap-2 u-pad-1-2">
              <span className="u-flex u-flex-col u-minw-0">
                <span className="u-flex u-items-center u-gap-1-5 u-fs-13">
                  <span aria-hidden className="u-iflex muted"><HashIcon size={13} /></span>
                  <span className="u-truncate">{r.channel?.name ?? r.conversationId}</span>
                  {r.channel?.visibility === 'private' ? <span className="muted u-fs-11">· {t('visibilityPrivate')}</span> : null}
                </span>
                {/* ADR 0192 D8 — reasons to join: what the room is for + who's in it. */}
                {r.channel?.description && <span className="muted u-fs-12 u-truncate">{r.channel.description}</span>}
                {(r.memberCount !== undefined || r.agentCount !== undefined) && (
                  <span className="muted u-fs-11 u-mono">
                    {[
                      r.memberCount !== undefined ? t('chatChannels:channelMemberCount', { count: r.memberCount }) : null,
                      r.agentCount ? t('chatChannels:channelAgentCount', { count: r.agentCount }) : null,
                      r.lastActivityAt ? t('chatChannels:channelLastActivity', { time: formatRelativeTime(r.lastActivityAt) }) : null,
                    ].filter(Boolean).join(' · ')}
                  </span>
                )}
              </span>
              {r.joined ? (
                <Button variant="secondary" size="sm" onClick={() => { onOpen(r.conversationId); onClose(); }}>{t('chatChannels:openChannelCta')}</Button>
              ) : (
                <Button variant="primary" size="sm" disabled={busy} onClick={() => onJoin(r.conversationId)}>{t('chatChannels:joinChannelCta')}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
