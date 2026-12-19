/** The ads that could not be confirmed paused, each with why (ADR 0952 D1). Shared by the
 *  campaign page's notice and the delete dialog. */
import { useTranslation } from 'react-i18next';
import type { UnconfirmedAd } from './campaignStudioClient.js';

export function UnconfirmedAdsList({ ads }: { ads: readonly UnconfirmedAd[] }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  return (
    <ul className="u-mt-1 u-mb-2">
      {ads.map((a) => (
        <li key={`${a.platform}:${a.platformCampaignId}`}>
          {t('adPauseItem', {
            platform: t(`platform_${a.platform}`, { defaultValue: a.platform }),
            name: a.name ? `${a.name} (${a.platformCampaignId})` : a.platformCampaignId,
            reason: t(`adPauseReason_${a.reason}`),
          })}
        </li>
      ))}
    </ul>
  );
}
