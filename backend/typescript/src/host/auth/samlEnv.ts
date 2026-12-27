/**
 * The host-wide SAML provider as the environment configures it, and nothing else:
 * no SAML library, so `accessControlService` can ask which tenant SAML users share
 * without loading one. `samlSso.ts` builds its settings from this.
 */
import { isPersonalTenantId } from '../requestSubject.js';

export interface SamlEnv {
  entryPoint: string;
  issuer: string;
  callbackUrl: string;
  /** As written in the environment: PEM or a bare base64 body. */
  idpCert: string;
  /** Tenant SAML-authenticated users belong to (a white-label org tenant). */
  tenantId: string;
}

/** `null` when SAML is not configured. All four values are needed. */
export function samlEnv(): SamlEnv | null {
  const entryPoint = process.env.OPENWOP_SAML_IDP_SSO_URL;
  const idpCert = process.env.OPENWOP_SAML_IDP_CERT;
  const issuer = process.env.OPENWOP_SAML_SP_ENTITY_ID;
  const callbackUrl = process.env.OPENWOP_SAML_ACS_URL;
  if (!entryPoint || !idpCert || !issuer || !callbackUrl) return null;
  // A blank value (`OPENWOP_SAML_TENANT=` in an env file) means "not set". Read as a
  // tenant named '' it put every SAML user in one nobody could be made owner of.
  return { entryPoint, issuer, callbackUrl, idpCert, tenantId: process.env.OPENWOP_SAML_TENANT?.trim() || 'default' };
}

/**
 * Server-start guard. A personal-shaped tenant (`user:` / `anon:`) belongs to one
 * person, and every check in the app treats whoever is in it as its owner. Pointing
 * SAML at one makes every SAML user that owner, so the server does not start.
 */
export function samlTenantStartupError(): string | null {
  const s = samlEnv();
  if (!s || !isPersonalTenantId(s.tenantId)) return null;
  return 'OPENWOP_SAML_TENANT names a personal workspace (`user:…` or `anon:…`). Everyone who signs in through SAML '
    + 'would be its owner. Set it to a shared tenant, for example your company name.';
}
