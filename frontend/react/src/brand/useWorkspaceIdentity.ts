/**
 * The workspace's own logo, read once per session (ADR 1193 D4/D5).
 *
 * Module-cached like `useEffectiveAccess`: ONE `GET …/brand/workspace-identity`
 * after sign-in, shared by every consumer (the sidebar, `<WorkspaceLogo>`, an
 * adopter's print view), so the shell never fans out a read per component (the
 * rate-limit fan-out rule). The read waits for a signed-in account
 * (`useAccountPresence() === true`): pre-login and public chrome keep the app
 * brand and never ask. A sign-in or workspace switch (`onAuthChange`) drops the
 * cached answer and the next consumer reads again.
 *
 * Fail-closed to the app brand: until resolved, and on a failed read, the
 * identity is `null` and the chrome renders the app's own logo. A failed read is
 * kept distinct (`failed`) so a settings surface can say so instead of claiming
 * "no workspace logo".
 *
 * After a PUT, call `refreshWorkspaceIdentity()` (or `setWorkspaceIdentityBrand`,
 * which does both) so the chrome picks the change up without a reload.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { BrandConfig } from './defaults.js';
import { useAccountPresence } from '../auth/accountPresence.js';
import { onAuthChange } from '../client/config.js';
import {
  getWorkspaceIdentity,
  hasLogo,
  putWorkspaceIdentity,
  type WorkspaceIdentity,
  type WorkspaceIdentityRead,
} from './workspaceIdentityClient.js';

export type { WorkspaceIdentity } from './workspaceIdentityClient.js';

export interface WorkspaceIdentityState {
  identity: WorkspaceIdentity | null;
  brandId: string | null;
  resolved: boolean;
  failed: boolean;
}

const PENDING: WorkspaceIdentityState = { identity: null, brandId: null, resolved: false, failed: false };
let snapshot: WorkspaceIdentityState = PENDING;
let inflight: Promise<void> | null = null;
let epoch = 0;
let authSubscribed = false;
const listeners = new Set<() => void>();

function publish(next: WorkspaceIdentityState): void {
  snapshot = next;
  for (const fn of listeners) fn();
}

function settle(read: WorkspaceIdentityRead): WorkspaceIdentityState {
  return { identity: read.identity ?? null, brandId: read.brandId ?? null, resolved: true, failed: false };
}

function load(): Promise<void> {
  if (inflight) return inflight;
  if (snapshot.resolved) return Promise.resolve();
  const owner = epoch;
  const request: Promise<void> = getWorkspaceIdentity().then(
    (read) => { if (owner === epoch) publish(settle(read)); },
    () => { if (owner === epoch) publish({ ...PENDING, resolved: true, failed: true }); },
  ).finally(() => { if (inflight === request) inflight = null; });
  inflight = request;
  return request;
}

function invalidate(): void {
  epoch += 1;
  inflight = null;
  publish(PENDING);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!authSubscribed) {
    authSubscribed = true;
    // A different account or workspace has a different identity: forget this one.
    onAuthChange(() => invalidate());
  }
  return () => { listeners.delete(listener); };
}
const readSnapshot = (): WorkspaceIdentityState => snapshot;

/** Re-read after a change (the Appearance section calls this after its PUT). */
export function refreshWorkspaceIdentity(): Promise<void> {
  invalidate();
  return load();
}

/** PUT the workspace's identity brand (or `null` to use the app's logo), then
 *  publish the server's answer to every consumer. Throws the request's error. */
export async function setWorkspaceIdentityBrand(brandId: string | null): Promise<WorkspaceIdentityRead> {
  const read = await putWorkspaceIdentity(brandId);
  epoch += 1;
  inflight = null;
  publish(settle(read));
  return read;
}

/** The cached workspace identity. Reads only once a signed-in account is present. */
export function useWorkspaceIdentity(): WorkspaceIdentityState {
  const state = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
  const signedIn = useAccountPresence() === true;
  useEffect(() => {
    if (signedIn && !state.resolved) void load();
  }, [signedIn, state.resolved]);
  return signedIn ? state : PENDING;
}

/**
 * The app brand with the workspace's logo laid over it (D4), for the signed-in
 * chrome. Unchanged when the workspace has no logo. A workspace with only a mark
 * shows its mark + its name (never the app's lockup beside it); with only a
 * lockup, the compact rail keeps the app's mark rather than a blank slot.
 */
export function withWorkspaceLogo(brand: BrandConfig, identity: WorkspaceIdentity | null): BrandConfig {
  const logo = identity?.logo;
  if (!identity || !logo || !hasLogo(logo)) return brand;
  return {
    ...brand,
    productName: identity.productName || brand.productName,
    markSrc: logo.markSrc || brand.markSrc,
    markSrcDark: logo.markSrc ? (logo.markSrcDark ?? '') : brand.markSrcDark,
    lockupSrc: logo.lockupSrc ?? '',
    lockupSrcDark: logo.lockupSrc ? (logo.lockupSrcDark ?? '') : '',
  };
}

/** Test seam — the cache is module-level. */
export function __resetWorkspaceIdentityForTests(): void {
  epoch += 1;
  inflight = null;
  snapshot = PENDING;
}
