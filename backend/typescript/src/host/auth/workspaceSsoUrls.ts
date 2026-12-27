/** ADR-1345 D2 — the addresses a workspace gives its provider. The entity id IS
 *  the metadata address, so each connection is its own audience. `publicBase` is
 *  the configured one (`configuredPublicBaseUrl()`), never the request's Host. */
import { vendorPath } from '../../middleware/protocolVersion.js';

export function workspaceSsoUrls(publicBase: string, connectionId: string): { entityId: string; acsUrl: string; loginUrl: string } {
  const at = (leaf: string): string => `${publicBase.replace(/\/+$/, '')}${vendorPath(`/auth/saml/c/${connectionId}/${leaf}`)}`;
  return { entityId: at('metadata'), acsUrl: at('acs'), loginUrl: at('login') };
}
