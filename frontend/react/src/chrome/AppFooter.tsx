/** The signed-in app's footer: the brand's own app line (ADR 1107 D4) and the privacy
 *  link. The public site's `footerText` is a sentence for visitors and is not shown here. */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useBrand } from '../brand/BrandProvider.js';
import { PRIVACY_HREF } from '../brand/privacyHref.js';

export function AppFooter(): JSX.Element {
  const { t } = useTranslation('chrome');
  const { appFooterText } = useBrand();
  return (
    <footer className="app-footer">
      {appFooterText ? <>{appFooterText} ·{' '}</> : null}
      <Link to={PRIVACY_HREF}>{t('footerPrivacy')}</Link>
    </footer>
  );
}
