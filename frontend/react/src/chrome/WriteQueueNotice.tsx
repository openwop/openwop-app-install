/**
 * ADR 0873 D14 — says what is waiting on this device, and what the server refused.
 * Mounted once by the shell, and only when a feature may queue writes; it also runs the
 * sending. Nothing shows while nothing waits.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { Notice } from '../ui/Notice.js';
import { discardQueuedWrite, queuedWrites, retryQueuedWrite, startWriteQueue, subscribeQueuedWrites, type QueuedWrite } from '../sw/writeQueue.js';

export function WriteQueueNotice(): JSX.Element | null {
  const { t } = useTranslation('chrome');
  const [writes, setWrites] = useState<QueuedWrite[]>([]);
  useEffect(() => {
    let live = true;
    const read = (): void => { void queuedWrites().then((w) => { if (live) setWrites(w); }); };
    read();
    const unsubscribe = subscribeQueuedWrites(read);
    const stop = startWriteQueue();
    return () => { live = false; unsubscribe(); stop(); };
  }, []);
  const waiting = writes.filter((w) => w.refused === undefined).length;
  return writes.length === 0 ? null : (
    <>
      {waiting > 0 ? <Notice variant="info">{t('queuedWritesWaiting', { count: waiting })}</Notice> : null}
      {writes.filter((w) => w.refused !== undefined).map((w) => (
        <Notice
          key={w.id}
          variant="warning"
          title={t('queuedWriteRefused', { label: w.label })}
          actions={(
            <>
              <Button variant="secondary" size="sm" onClick={() => { void retryQueuedWrite(w.id); }}>{t('queuedWriteRetry')}</Button>
              <Button variant="secondary" size="sm" onClick={() => discardQueuedWrite(w.id)}>{t('queuedWriteDiscard')}</Button>
            </>
          )}
        >
          {w.refused}
        </Notice>
      ))}
    </>
  );
}
