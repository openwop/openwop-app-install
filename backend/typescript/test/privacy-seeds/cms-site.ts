/** ADR 1227 D3 — the site records that name a person (ADRs 1365, 1366, 1368). They hold ids only, so
 *  the probe is the component's or the release's id. Through the stores: the services need live pages. */
import { components, componentVersions, versionIdOf } from '../../src/features/cms/componentStore.js';
import { frozenItems, itemKey, releases } from '../../src/features/cms/releaseStore.js';
import { proposals } from '../../src/features/cms/proposalStore.js';
import type { PrivacySeed } from './kit.js';

export const cmsSiteSeed: PrivacySeed = {
  id: 'cms-site', owner: 'cms',
  covers: ['cms:component', 'cms:componentversion', 'cms:release', 'cms:releaseitem', 'cms:proposal'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const at = new Date().toISOString();
    const made = { tenantId, orgId, createdBy: userId, updatedBy: userId, createdAt: at, updatedAt: at };
    const componentId = ctx.probe('cms:component');
    const releaseId = ctx.probe('cms:release');
    await components.put({ ...made, componentId, name: 'Card', version: 1, revision: 1, design: {} as never });
    await componentVersions.put({ versionId: versionIdOf(componentId, 1), componentId, tenantId, orgId, version: 1, design: {} as never, publishedBy: userId, publishedAt: at });
    await releases.put({ ...made, releaseId, name: 'Launch', version: 1, state: 'live', items: [], submittedBy: userId, publishedBy: userId });
    await frozenItems.put({ itemId: itemKey(releaseId, 'p'), releaseId, tenantId, orgId, kind: 'page', pageId: 'p', baseVersion: 1, content: { title: 'P', sections: [] }, by: userId, at });
    const proposalId = ctx.probe('cms:proposal');
    await proposals.put({ proposalId, tenantId, orgId, pageId: 'p', userId, summary: 'S', items: [], createdAt: at, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    const probeOf = (ns: string): string => (ns === 'cms:proposal' ? proposalId : ns.startsWith('cms:component') ? componentId : releaseId);
    return this.covers.map((namespace) => ({ namespace, kind: 'subject' as const, probe: probeOf(namespace) }));
  },
};
