/**
 * Tagged links (ADR 0956 D5, ANL-05) — the second view of Campaign Intelligence:
 * build one, set the naming rules, check links that exist, and fix wrong names.
 *
 * Every rule verdict comes from the server's one linter. The panel is remounted per
 * organization (`key`), so drafts, results and late answers of the one before are
 * dropped rather than shown under the new name.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getUtmPolicy, type UtmPolicyView } from '../campaignIntelClient.js';
import { LinkAliasesSection, type CampaignsRead } from './LinkAliasesSection.js';
import { LinkBuilderSection } from './LinkBuilderSection.js';
import { LinkCheckerSection } from './LinkCheckerSection.js';
import { NamingRulesSection } from './NamingRulesSection.js';

export interface TaggedLinksPanelProps {
  orgId: string;
  campaigns: CampaignsRead;
  onRetryCampaigns: () => void;
  onAliasesChanged: () => void;
  /** Unsaved edits to the rules; the page asks before it throws them away. */
  onDirtyChange: (dirty: boolean) => void;
}

export function TaggedLinksPanel(props: TaggedLinksPanelProps): JSX.Element {
  return <TaggedLinksForOrg key={props.orgId} {...props} />;
}

function TaggedLinksForOrg({ orgId, campaigns, onRetryCampaigns, onAliasesChanged, onDirtyChange }: TaggedLinksPanelProps): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const [rules, setRules] = useState<UtmPolicyView | null>(null);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  const ticket = useRef(0);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    setRules(null);
    setFailed(false);
    try {
      const next = await getUtmPolicy(orgId);
      if (live.current && mine === ticket.current) setRules(next);
    } catch {
      if (live.current && mine === ticket.current) setFailed(true);
    }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  // The save's answer carries no `canEdit`; a save that landed is proof of it.
  const onSaved = (next: UtmPolicyView): void => setRules({ ...next, canEdit: true });
  const version = rules?.version ?? null;
  return (
    <>
      <p className="u-mt-0">{t('utmLede')}</p>
      <LinkBuilderSection orgId={orgId} policy={rules?.policy ?? null} rulesVersion={version} />
      <NamingRulesSection orgId={orgId} view={rules} failed={failed} onRetry={() => { void load(); }} onDirtyChange={onDirtyChange} onSaved={onSaved} />
      <LinkCheckerSection orgId={orgId} rulesVersion={version} />
      <LinkAliasesSection orgId={orgId} campaigns={campaigns} onRetryCampaigns={onRetryCampaigns} onChanged={onAliasesChanged} />
    </>
  );
}
