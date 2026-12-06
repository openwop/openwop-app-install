/**
 * The workspace's own logo, or a fallback (ADR 1193 D5). For adopter print views
 * and exports (CasaVoga CV-0258): a mood board, an estimate or a schedule carries
 * the design firm's logo when its workspace has chosen one, and whatever the
 * caller passes as `fallback` otherwise (nothing, by default).
 *
 * Renders through `BrandLogo`, so a dark variant shows in dark mode exactly as the
 * chrome's does. The artwork is decorative (alt=""): pass `label` when the logo is
 * the only thing naming the firm, and it becomes one labelled image.
 */
import type { ReactNode } from 'react';
import { BrandLogo } from './BrandLogo.js';
import { useWorkspaceIdentity } from './useWorkspaceIdentity.js';

export function WorkspaceLogo({
  variant = 'lockup',
  className,
  label,
  fallback = null,
}: {
  /** `lockup` prefers the full lockup (then the mark); `mark` prefers the mark. */
  variant?: 'lockup' | 'mark';
  /** Slot class for the `<img>` (sizes the artwork). */
  className?: string;
  /** Accessible name, when no adjacent text names the workspace. */
  label?: string;
  /** Rendered when the workspace has no logo (or it has not loaded). */
  fallback?: ReactNode;
}): JSX.Element {
  const { identity } = useWorkspaceIdentity();
  const logo = identity?.logo;
  const lockup = logo?.lockupSrc ? { src: logo.lockupSrc, dark: logo.lockupSrcDark } : undefined;
  const mark = logo?.markSrc ? { src: logo.markSrc, dark: logo.markSrcDark } : undefined;
  const pick = variant === 'lockup' ? (lockup ?? mark) : (mark ?? lockup);
  if (!pick) return <>{fallback}</>;
  const art = <BrandLogo src={pick.src} srcDark={pick.dark || undefined} {...(className ? { imgClassName: className } : {})} />;
  return label ? <span role="img" aria-label={label}>{art}</span> : art;
}
