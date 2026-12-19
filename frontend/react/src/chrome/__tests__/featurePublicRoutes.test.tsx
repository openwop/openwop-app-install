/**
 * Core-shrink S8 (ADR 0630 P1d/P1e) — the anonymous public pages App.tsx used to
 * hand-wire (store, form fill, funnel viewer, booking, signing, podcasts,
 * attestation verify, docs) are declared on their features' `publicRoutes` and
 * resolved through `findFeaturePublicRoute`.
 *
 * Guards the claims that make the move behaviour-identical:
 *   1. Each public path resolves to the feature that owns it, with the same props
 *      App.tsx used to pass (the element is inspected, not rendered).
 *   2. No path is accepted by two features' matchers: "first match wins" would
 *      pick one silently.
 *   3. No host-owned public path (front page, `/p/:slug`, blog, pricing, privacy,
 *      shared, present-remote) is accepted by a feature matcher. (The invitation
 *      accept page left this list in core-shrink Wave 1: `orgs` owns it now.) The
 *      feature branch sits mid-cascade in App.tsx, so a feature path that
 *      overlapped a host branch would change which page renders; with disjoint
 *      paths the position changes nothing.
 *   4. A docs URL in a non-canonical spelling still redirects (ADR 1057 D1),
 *      keeping the query and hash.
 */
import { describe, it, expect } from 'vitest';
import { isValidElement, type ReactElement } from 'react';
import { Navigate } from 'react-router-dom';
import { FRONTEND_FEATURES, findFeaturePublicRoute } from '../../features/registry.js';

const loc = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });

function renderAt(pathname: string, search = '', hash = ''): { featureId: string; el: ReactElement<Record<string, unknown>> } {
  const r = findFeaturePublicRoute(pathname);
  if (!r) throw new Error(`no feature public route for ${pathname}`);
  const el = r.render(loc(pathname, search, hash));
  if (!isValidElement(el)) throw new Error(`render(${pathname}) is not an element`);
  return { featureId: r.featureId, el: el as ReactElement<Record<string, unknown>> };
}

/** path → [owning feature, the props App.tsx passed before S8]. */
const OWNED: Array<[string, string, Record<string, unknown>]> = [
  ['/store/org-1', 'commerce', { orgId: 'org-1' }],
  ['/f/form-1', 'forms', { formId: 'form-1' }],
  ['/fn/org-1/spring', 'funnels', { orgId: 'org-1', slug: 'spring' }],
  ['/book/manage/tok-1', 'crm', { token: 'tok-1' }],
  ['/book/intro-call', 'crm', { slug: 'intro-call' }],
  ['/sign/tok-2', 'crm', { token: 'tok-2' }],
  ['/verify/tok-3', 'job-search', { token: 'tok-3' }],
  ['/pod/org-1', 'podcasts', { view: { orgId: 'org-1' } }],
  ['/pod/org-1/show-a/ep-1', 'podcasts', { view: { orgId: 'org-1', showSlug: 'show-a', episodeSlug: 'ep-1' } }],
  ['/docs', 'docs', { orgId: 'host-site', slug: null }],
  ['/docs/welcome', 'docs', { orgId: 'host-site', slug: 'welcome' }],
  ['/start-trial', 'billing', {}],
  // Core-shrink Wave 1 (ADR 1241): the invite-accept page moved from App.tsx to the `orgs` feature.
  ['/invitations/accept', 'orgs', {}],
];

/** Public paths App.tsx still owns itself (it renders them before or after the feature branch). */
const HOST_PUBLIC = ['/', '/p/features', '/blog', '/blog/a-post', '/pricing', '/privacy', '/shared/tok-4', '/present-remote/tok-5'];

describe('feature public routes (core-shrink S8)', () => {
  it.each(OWNED)('%s renders %s with the props App.tsx passed', (path, featureId, props) => {
    const r = renderAt(path);
    expect(r.featureId).toBe(featureId);
    for (const [k, v] of Object.entries(props)) expect(r.el.props[k]).toEqual(v);
  });

  it('the funnel viewer keeps its per-funnel key (a remount between funnels)', () => {
    expect(renderAt('/fn/org-1/spring').el.key).toBe('org-1/spring');
  });

  it('a docs URL in another spelling redirects to the canonical one, keeping query and hash', () => {
    const { el } = renderAt('/docs/Welcome/', '?q=1', '#top');
    expect(el.type).toBe(Navigate);
    expect(el.props).toMatchObject({ replace: true, to: '/docs/welcome?q=1#top' });
    expect(renderAt('/docs/').el.props).toMatchObject({ to: '/docs' });
  });

  it('no path is accepted by two features', () => {
    for (const path of [...OWNED.map(([p]) => p), '/docs/Welcome/', ...HOST_PUBLIC]) {
      const owners = FRONTEND_FEATURES.filter((f) => (f.publicRoutes ?? []).some((r) => r.match(path))).map((f) => f.id);
      expect(owners.length, `${path}: ${owners.join(', ')}`).toBeLessThanOrEqual(1);
    }
  });

  it('no host-owned public path is accepted by a feature matcher', () => {
    for (const path of HOST_PUBLIC) expect(findFeaturePublicRoute(path), path).toBeUndefined();
  });

  it('a workspace path is not public', () => {
    for (const path of ['/dashboard', '/crm', '/forms/form-1', '/funnels/f-1', '/commerce']) {
      expect(findFeaturePublicRoute(path), path).toBeUndefined();
    }
  });

  it('the invite-accept match keeps App.tsx\'s trailing-slash tolerance and nothing wider', () => {
    for (const p of ['/invitations/accept', '/invitations/accept/', '/invitations/accept//']) expect(findFeaturePublicRoute(p)?.featureId, p).toBe('orgs');
    for (const p of ['/invitations', '/invitations/accept/x', '/invitations/acceptx', '/orgs/invitations/accept']) expect(findFeaturePublicRoute(p), p).toBeUndefined();
    const withoutOrgs = FRONTEND_FEATURES.filter((f) => f.id !== 'orgs');
    expect(findFeaturePublicRoute('/invitations/accept', withoutOrgs)).toBeUndefined();
  });

  it('a distribution without the feature has no public page for its path', () => {
    const without = FRONTEND_FEATURES.filter((f) => f.id !== 'forms' && f.id !== 'docs');
    expect(findFeaturePublicRoute('/f/form-1', without)).toBeUndefined();
    expect(findFeaturePublicRoute('/docs', without)).toBeUndefined();
    expect(findFeaturePublicRoute('/store/org-1', without)?.featureId).toBe('commerce');
  });
});
