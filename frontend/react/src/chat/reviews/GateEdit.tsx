/**
 * Edit-then-approve on an approval gate (issue 7222, RFC 0183 `edit-accept`), shared by the
 * chat card and `interrupts/ApprovalCard`. Shown only when a feature registered an editor
 * for the held draft's type (`approvalArtifactEditors`); otherwise the card is unchanged.
 */
import { Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/index.js';
import { featureApprovalArtifactEditors } from '../../features/featureExtensions.js';
import { getArtifact, getArtifactRevision, type ArtifactProjection } from '../artifacts/artifactClient.js';

/** A JSON object or list as data, anything else as the text it is (a draft of `42` stays text). */
function draftOf(content: string): unknown {
  try {
    const v = JSON.parse(content) as unknown;
    return v !== null && typeof v === 'object' ? v : content;
  } catch { return content; }
}

export function GateEdit({ artifactId, revisionId, disabled, onSend }: {
  artifactId: string;
  revisionId: string;
  disabled: boolean;
  onSend: (edited: unknown) => void;
}): JSX.Element | null {
  const { t } = useTranslation('chat');
  const [artifact, setArtifact] = useState<ArtifactProjection | null>(null);
  const [draft, setDraft] = useState<{ value: unknown; changed: boolean } | null>(null);
  const [state, setState] = useState<'closed' | 'loading' | 'failed'>('closed');
  const editors = featureApprovalArtifactEditors();

  useEffect(() => {
    if (editors.length === 0) return;
    let live = true;
    // A failed read leaves the plain card: the evidence block above says what went wrong.
    getArtifact(artifactId).then((a) => { if (live) setArtifact(a); }, () => undefined);
    return () => { live = false; };
  }, [artifactId, editors.length]);

  const Editor = editors.find((e) => e.artifactTypeId === artifact?.artifactTypeId)?.component;
  if (!artifact || !Editor) return null;

  const open = async (): Promise<void> => {
    setState('loading');
    try {
      const { content } = await getArtifactRevision(artifactId, revisionId);
      if (content === undefined) throw new Error('no content');
      setDraft({ value: draftOf(content), changed: false });
      setState('closed');
    } catch { setState('failed'); }
  };

  if (!draft) {
    return (
      <div className="u-flex u-flex-col u-gap-1-5 u-mbox-b2">
        {state === 'failed' ? <Notice variant="error" announce={t('gateEditUnreadable')}>{t('gateEditUnreadable')}</Notice> : null}
        <div className="button-row">
          <Button variant="secondary" disabled={disabled || state === 'loading'} onClick={() => { void open(); }}>{t('gateEditOpen')}</Button>
        </div>
      </div>
    );
  }
  return (
    <section className="u-flex u-flex-col u-gap-2 u-mbox-b2" aria-label={t('gateEditHeading')}>
      <Suspense fallback={<p className="muted u-fs-12 u-m-0">{t('previewLoading')}</p>}>
        <Editor artifact={artifact} value={draft.value} disabled={disabled} onChange={(value) => setDraft({ value, changed: true })} />
      </Suspense>
      <div className="button-row">
        <Button variant="secondary" disabled={disabled} onClick={() => setDraft(null)}>{t('gateEditDiscard')}</Button>
        <Button variant="primary" disabled={disabled || !draft.changed} onClick={() => onSend(draft.value)}>{t('gateEditSend')}</Button>
      </div>
    </section>
  );
}
