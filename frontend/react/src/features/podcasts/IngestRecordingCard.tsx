/**
 * ADR 0562 P3b — "Bring in a recording": the Studio's door to the AI ingest lane.
 *
 * It is NOT a second chat (CLAUDE.md "AI chat — reuse, never recreate"). It uploads
 * the audio through the one media upload path, stages a composer draft naming the
 * upload and the project, and opens the ONE chat scoped to the Podcast Producer
 * (`/?agent=…`, the composer-seed deep-link precedent). The user sends the turn; the
 * Producer calls its ingest tool; the run's draft waits for the user's approval there.
 *
 * Uploads only, by the user's decision: no link field, nothing fetched from outside.
 * Shown only with the `podcasts-ai-ingest` toggle on and write access (the tool and
 * the route refuse without them; this only avoids offering a door that will refuse).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { SelectField } from '../../ui/Field.js';
import { toast } from '../../ui/toast.js';
import { ArrowUpToLineIcon } from '../../ui/icons/index.js';
import { blobToBase64 } from '../../client/blobToBase64.js';
import { MAX_ATTACHMENT_BYTES, uploadMediaAsset } from '../../client/mediaClient.js';
import { stageComposerDraft } from '../../chat/composerSeed.js';

export const PRODUCER_AGENT_ID = 'vendor.openwop-app.podcasts.agents.producer';

/** The audio types the host's upload allowlist takes (`allowedUploadMime.ts`). Safari
 *  and macOS report `.m4a` as `audio/x-m4a`, which the host knows as `audio/mp4`. */
const AUDIO_ACCEPT = 'audio/mpeg,audio/mp4,audio/x-m4a,audio/wav,audio/x-wav,audio/webm,audio/ogg,.mp3,.m4a,.wav,.webm,.ogg';
const BY_EXT: Record<string, string> = { mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm', ogg: 'audio/ogg' };
const ALLOWED = new Set(['audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/ogg']);

/** The upload content type for a picked file, or null when the host would refuse it. */
export function audioMimeOf(file: File): string | null {
  const raw = file.type === 'audio/x-m4a' ? 'audio/mp4' : file.type;
  const mime = raw || BY_EXT[file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase()] || '';
  return ALLOWED.has(mime) ? mime : null;
}

export function IngestRecordingCard({ orgId, projects, fixedProjectId }: {
  orgId: string;
  projects: ReadonlyArray<{ id: string; name: string }>;
  fixedProjectId?: string;
}): JSX.Element {
  const { t } = useTranslation('podcasts');
  const navigate = useNavigate();
  const [projectId, setProjectId] = useState(fixedProjectId ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const maxMb = Math.floor(MAX_ATTACHMENT_BYTES / (1024 * 1024));

  const start = async (): Promise<void> => {
    if (!file || !projectId) return;
    const mime = audioMimeOf(file);
    if (!mime) { toast.error(t('ingestNotAudio')); return; }
    if (file.size > MAX_ATTACHMENT_BYTES) { toast.error(t('ingestTooLarge', { mb: maxMb })); return; }
    setBusy(true);
    try {
      // The project owns the upload (ADR 1211), so only people who can read the
      // project can play it, and the ingest tool's asset check accepts it.
      const url = await uploadMediaAsset(await blobToBase64(file), mime, file.name, { orgId, ownerSubject: { kind: 'project', id: projectId } });
      stageComposerDraft(t('ingestSeed', { name: file.name, notebookId: projectId, url }));
      navigate(`/?agent=${encodeURIComponent(PRODUCER_AGENT_ID)}`);
    } catch {
      toast.error(t('ingestUploadFailed'));
      setBusy(false);
    }
  };

  return (
    <div className="surface-card u-p-4 u-grid u-gap-3">
      <h2 className="nb-panel__title"><ArrowUpToLineIcon size={16} /> {t('ingestTitle')}</h2>
      <p className="u-text-sm muted">{t('ingestBody')}</p>
      <form className="u-grid u-gap-2" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        {fixedProjectId ? null : (
          <SelectField label={t('ingestProjectLabel')} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">{t('ingestProjectPlaceholder')}</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SelectField>
        )}
        <label className="u-grid u-gap-1">
          <span className="u-text-sm">{t('ingestFileLabel')}</span>
          <input type="file" className="ui-input" accept={AUDIO_ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </label>
        <Button variant="primary" type="submit" disabled={busy || !file || !projectId}>
          <ArrowUpToLineIcon size={14} /> {busy ? t('ingestUploading') : t('ingestStart')}
        </Button>
      </form>
    </div>
  );
}
