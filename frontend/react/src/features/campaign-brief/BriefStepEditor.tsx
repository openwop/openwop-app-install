/**
 * The campaign's Brief step (ADR 1246 D7 / P6): the SAME `BriefEditor` the
 * `/campaign-brief` page renders, loaded for one brief. One editor, never two.
 *
 * It owns only the reads the page owns for the editor (the brief, the client's
 * brands and personas) and the same failure states; every edit, autosave,
 * validation and the Confirm act are the editor's.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { MegaphoneIcon } from '../../ui/icons/index.js';
import { stageComposerDraft } from '../../chat/composerSeed.js';
import { BriefEditor, type BrandCatalogState } from './BriefEditor.js';
import {
  getBrief, listBrands, listPersonas, FeatureDisabledError, BRIEF_STRATEGIST_AGENT,
  type BrandRef, type CampaignBrief, type Persona,
} from './campaignBriefClient.js';

export function BriefStepEditor({ briefId, onChanged }: {
  briefId: string;
  /** After the brief changes (saved, confirmed), so the campaign re-reads its progress. */
  onChanged?: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-brief');
  const navigate = useNavigate();
  const [brief, setBrief] = useState<CampaignBrief | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed' | 'disabled'>('loading');
  const [failedMsg, setFailedMsg] = useState<string | null>(null);
  const [brands, setBrands] = useState<BrandRef[] | null>(null);
  const [brandsFailed, setBrandsFailed] = useState(false);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [personasReadFailed, setPersonasReadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // ADR 1272 — the editor's form is seeded once: re-open it after proposals are applied.
  const [editorEpoch, setEditorEpoch] = useState(0);
  const brandsState: BrandCatalogState = brandsFailed ? 'failed' : brands === null ? 'loading' : 'ready';

  const load = useCallback(async (): Promise<void> => {
    try {
      const b = await getBrief(briefId);
      setBrief(b);
      setState('ready');
    } catch (e) {
      if (e instanceof FeatureDisabledError) { setState('disabled'); return; }
      setFailedMsg(e instanceof Error ? e.message : null);
      setState('failed');
    }
  }, [briefId]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!brief) return;
    void listBrands(brief.orgId).then(setBrands).catch(() => setBrandsFailed(true));
    setPersonasReadFailed(false);
    void listPersonas(brief.orgId).then(setPersonas).catch(() => setPersonasReadFailed(true));
    // Only the client decides these reads, not every refresh of the brief.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brief?.orgId]);

  const changed = useCallback(async (): Promise<void> => {
    setError(null);
    await load();
    onChanged?.();
  }, [load, onChanged]);

  if (state === 'loading') return <StateCard icon={<MegaphoneIcon size={20} />} title={t('loadingBriefs')} loading />;
  if (state === 'disabled') return <StateCard icon={<MegaphoneIcon size={22} />} title={t('notEnabledTitle')} body={t('notEnabledBody')} />;
  if (state === 'failed' || !brief) return <StateCard announce icon={<MegaphoneIcon size={22} />} title={t('common:loadFailedTitle')} body={failedMsg ?? t('common:loadFailedBody')} />;
  return (
    <div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      <BriefEditor
        key={`${brief.id}:${editorEpoch}`}
        brief={brief} brands={brands ?? []} brandsState={brandsState} personas={personas} personasReadFailed={personasReadFailed}
        onChanged={changed} onError={setError}
        onSeedsApplied={async (out) => { setPersonas((prev) => [...prev, ...out.personas]); setBrief(out.brief); await changed(); setEditorEpoch((e) => e + 1); }}
        onPersonaCreated={(p) => setPersonas((prev) => [...prev, p])}
        onOpenStrategist={(intent) => {
          // The same hand-off the brief page makes: the ONE chat, with a draft naming this brief.
          stageComposerDraft(t(intent === 'research' ? 'strategistResearchDraft' : 'strategistKernelDraft', { name: brief.name, briefId: brief.id, orgId: brief.orgId }));
          void navigate(`/?agent=${encodeURIComponent(BRIEF_STRATEGIST_AGENT)}`);
        }}
      />
    </div>
  );
}
