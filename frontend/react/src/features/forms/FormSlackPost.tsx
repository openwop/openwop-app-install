/**
 * ADR 0330 addition A3 (Campaign Studio FRM-11) — "Post new responses to Slack".
 *
 * Makes a workflow from the `forms-intake.notify-chat` chain with this form and the
 * chosen channel filled in, and binds it to the new-response event. Forms has no
 * Slack code: the chain posts through the WORKSPACE's Slack connection, because a
 * run an event starts acts for nobody (the host-event dispatcher's rule), so a
 * person's own connection is never used. The text is the form's title and link only. The workflow then lives on the workflows
 * and event bindings pages like any other, where it can be paused or deleted.
 */
import { useId, useState, type FormEvent, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { TextField } from '../../ui/Field.js';
import { instantiateChain } from '../../builder/persistence/backendStore.js';
import { createHostEventBinding } from '../../client/hostEventBindingsClient.js';

export const NOTIFY_CHAT_CHAIN = 'forms-intake.notify-chat';
export const SUBMISSION_EVENT = 'host.forms.submission.created';

export function FormSlackPost({ formId, clientOrgId }: { formId: string; clientOrgId?: string }): JSX.Element {
  const { t } = useTranslation('forms');
  const id = useId();
  const [channel, setChannel] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | { done: string } | { failed: true }>('idle');

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const ch = channel.trim();
    if (!ch) return;
    setState('busy');
    try {
      const made = await instantiateChain(NOTIFY_CHAT_CHAIN, { formId, channel: ch }, clientOrgId);
      await createHostEventBinding({ eventType: SUBMISSION_EVENT, workflowId: made.workflowId });
      setState({ done: ch });
      setChannel('');
    } catch {
      setState({ failed: true });
    }
  };

  return (
    <form className="u-grid u-gap-1" onSubmit={(e) => { void submit(e); }} aria-describedby={`${id}-hint`}>
      <p id={`${id}-hint`} className="u-label-sm muted u-m-0">{t('slackPostHint')}</p>
      <TextField label={t('slackPostTitle')} value={channel} placeholder="#leads" maxLength={80}
        onChange={(e) => setChannel(e.target.value)} disabled={state === 'busy'} />
      <div>
        <Button type="submit" disabled={state === 'busy' || !channel.trim()}>{t('slackPostSubmit')}</Button>
      </div>
      {typeof state === 'object' && 'done' in state ? (
        <p className="u-label-sm u-m-0" role="status">
          {t('slackPostDone', { channel: state.done })} <Link to="/event-bindings">{t('slackPostManage')}</Link>
        </p>
      ) : null}
      {typeof state === 'object' && 'failed' in state ? (
        <p className="u-label-sm u-m-0" role="alert">{t('slackPostFailed')}</p>
      ) : null}
    </form>
  );
}
