/** ADR 1227 P1 — host configuration stores that name the member who last set
 *  them (ADR 1169/1170 CAT-10 `eraseOperatorAttributionSubject`, the site-brand
 *  and cms language-settings erasers, the experiments creator eraser). Each keeps
 *  its row and tombstones the actor, so the evidence is `subject`: the row holds
 *  the user id and a probe the export returns. */
import { setGovernancePolicy } from '../../src/host/governanceService.js';
import { addDomain } from '../../src/host/customDomains.js';
import { generateKeyPairSync } from 'node:crypto';
import { createWorkspaceSsoConnection } from '../../src/host/auth/workspaceSso.js';
import { selfSignedCert } from '../helpers/selfSignedCert.js';
import { createHostEventBinding } from '../../src/host/hostEventDispatcher.js';
import { upsertA2aTask } from '../../src/host/a2aTaskStore.js';
import { activeWorkspacePrefsForSubjectExport, setActiveWorkspace } from '../../src/host/activeWorkspacePref.js';
import { setSiteBrandId } from '../../src/host/siteBrand.js';
import { createBrand } from '../../src/features/brand/brandService.js';
import { updateContentLanguageSettings } from '../../src/host/contentLocales.js';
import { createPage } from '../../src/features/cms/cmsService.js';
import { createRedirect } from '../../src/features/cms/redirectService.js';
import { createExperiment } from '../../src/features/cms/pageExperimentsService.js';
import { revokePack } from '../../src/host/packRevocations.js';
import { tombstonePack } from '../../src/host/packTombstones.js';
import { setSiteConfig } from '../../src/host/siteConfig/service.js';
import { saveConfig as saveToggleConfig } from '../../src/host/featureToggles/service.js';
import { setSecret } from '../../src/byok/secretResolver.js';
import { setHeadlessAiDefault } from '../../src/host/headlessAi.js';
import type { SubjectExportSections } from '../../src/host/subjectExport.js';
import { subjectEvidence, type Evidence, type PrivacySeed } from './kit.js';

/** A non-subject author for the parent rows a seed needs (a brand, a page), so
 *  those rows carry no marker of their own. */
export const SEED_AUTHOR = 'prv5-seed-author';

/** A few milliseconds of quiet, so a timestamp written between two of these is
 *  unique to that write: no other seed writes in the same millisecond, and the
 *  other workspace's timestamp cannot appear in the home export by chance. */
export const quiet = (): Promise<void> => new Promise((r) => setTimeout(r, 3));

/** Evidence whose probe is a value the store minted (an id or a timestamp the
 *  export returns), when the store has no field a seed may choose. */
export const mintedProbe = (namespace: string, probe: string): Evidence => ({ namespace, kind: 'subject', probe });

/** One string field of the first row of an export section. */
export function sectionField(sections: SubjectExportSections, section: string, field: string): string {
  const row = sections[section]?.[0];
  if (!row || typeof row !== 'object' || !(field in row)) throw new Error(`no ${section}.${field} in the export`);
  const v: unknown = (row as Record<string, unknown>)[field];
  if (typeof v !== 'string') throw new Error(`${section}.${field} is not a string`);
  return v;
}

export const governancePolicySeed: PrivacySeed = {
  id: 'host-governance-policy',
  owner: 'host',
  covers: ['governance:policy'],
  async run(ctx) {
    // An empty patch: only the attribution and the time change, nothing that
    // would gate the admin's later requests (MFA, provider allowlist).
    await quiet();
    const p = await setGovernancePolicy(ctx.subject.tenantId, {}, ctx.subject.userId);
    await quiet();
    // The export returns tenantId, updatedByUserId and updatedAt: the time is the
    // one value not shared with every other section.
    return [mintedProbe('governance:policy', p.updatedAt)];
  },
};

export const customDomainSeed: PrivacySeed = {
  id: 'host-custom-domain',
  owner: 'host',
  covers: ['custom-domains:domain'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await addDomain({ tenantId, orgId, createdBy: userId, hostname: `${ctx.probe('custom-domains:domain')}.prv5-privacy.net` });
    return [subjectEvidence(ctx, 'custom-domains:domain')];
  },
};

/** ADR-1345 — a workspace's own sign-on connection names the admin who added it. */
export const workspaceSsoSeed: PrivacySeed = {
  id: 'host-workspace-sso',
  owner: 'host',
  covers: ['auth:workspace-sso'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await createWorkspaceSsoConnection(tenantId, userId, {
      displayName: ctx.probe('auth:workspace-sso'),
      saml: { ssoUrl: 'https://idp.prv5.test/sso', idpEntityId: 'urn:prv5', certs: [selfSignedCert(generateKeyPairSync('rsa', { modulusLength: 2048 }))] },
    });
    return [subjectEvidence(ctx, 'auth:workspace-sso')];
  },
};

export const hostEventBindingSeed: PrivacySeed = {
  id: 'host-event-binding',
  owner: 'host',
  covers: ['hostevent:binding'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await createHostEventBinding({ tenantId, eventType: 'crm.contact.created', workflowId: ctx.probe('hostevent:binding'), createdBy: userId });
    return [subjectEvidence(ctx, 'hostevent:binding')];
  },
};

export const a2aTaskSeed: PrivacySeed = {
  id: 'host-a2a-task',
  owner: 'host',
  covers: ['a2a:task'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const id = ctx.probe('a2a:task');
    await upsertA2aTask({ taskId: id, runId: id, state: 'submitted', tenantId, principalId: userId, protocolVersion: '1.0' });
    return [subjectEvidence(ctx, 'a2a:task')];
  },
};

export const activeWorkspacePrefSeed: PrivacySeed = {
  id: 'host-active-workspace-pref',
  owner: 'host',
  covers: ['workspaces:active-pref'],
  // Host-global, one row per subject: a second workspace would overwrite it.
  otherTenant: false,
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    await quiet();
    await setActiveWorkspace(userId, tenantId, 'switch');
    await quiet();
    // The row is {subject, workspaceId, updatedAt}: the time is the probe.
    const at = sectionField({ prefs: await activeWorkspacePrefsForSubjectExport(tenantId, new Set([userId])) }, 'prefs', 'updatedAt');
    return [mintedProbe('workspaces:active-pref', at)];
  },
};

export const siteBrandSeed: PrivacySeed = {
  id: 'host-site-brand',
  owner: 'host',
  covers: ['site:brand'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const brand = await createBrand(tenantId, orgId, SEED_AUTHOR, { name: 'PRV-5 site brand', identity: { colors: { accent: '#336699' } } });
    await setSiteBrandId(tenantId, orgId, brand.id, userId);
    // The export returns the brand id the person chose.
    return [mintedProbe('site:brand', brand.id)];
  },
};

export const cmsLanguageSettingsSeed: PrivacySeed = {
  id: 'host-cms-language-settings',
  owner: 'host',
  covers: ['cms:langsettings'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await quiet();
    const s = await updateContentLanguageSettings(tenantId, orgId, { baseLocale: 'en', supportedLocales: ['fr'] }, userId);
    await quiet();
    return [mintedProbe('cms:langsettings', s.updatedAt)];
  },
};

export const cmsRedirectSeed: PrivacySeed = {
  id: 'cms-redirect',
  owner: 'cms',
  covers: ['cms:redirect'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    await createRedirect({ tenantId, orgId, createdBy: userId, approvalGateOn: false, fromPath: `/${ctx.probe('cms:redirect')}`, target: { path: '/new' } });
    return [subjectEvidence(ctx, 'cms:redirect')];
  },
};

export const experimentCreatorSeed: PrivacySeed = {
  id: 'host-experiment-creator',
  owner: 'host',
  covers: ['experiments:experiment'],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const page = await createPage({ tenantId, orgId, title: 'PRV-5 landing', createdBy: SEED_AUTHOR, sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
    await createExperiment({
      tenantId, orgId, pageId: page.pageId, name: ctx.probe('experiments:experiment'), createdBy: userId,
      variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'B', versionId: null, weight: 50 }],
    });
    return [subjectEvidence(ctx, 'experiments:experiment')];
  },
};

/** Host-global operator records (PENDING_D2_B): the eraser and its exporter
 *  reach them only from a tenant in `OPENWOP_SUPERADMIN_TENANTS`
 *  (`operatorAttributionErasure.ts` header), which the test's home workspace is
 *  not, so a workspace DSAR leaves the operator's user id on them by design. */
export const packRevocationSeed: PrivacySeed = {
  id: 'host-pack-revocation',
  owner: 'host',
  covers: ['pack-revocation'],
  otherTenant: false,
  async run(ctx) {
    await revokePack({ packName: `prv5.${ctx.probe('pack-revocation')}`, version: '1.0.0', reason: 'PRV-5 seed', by: ctx.subject.userId });
    return [subjectEvidence(ctx, 'pack-revocation')];
  },
};

export const packTombstoneSeed: PrivacySeed = {
  id: 'host-pack-tombstone',
  owner: 'host',
  covers: ['pack-tombstone'],
  otherTenant: false,
  async run(ctx) {
    await tombstonePack(`prv5.${ctx.probe('pack-tombstone')}`, ctx.subject.userId);
    return [subjectEvidence(ctx, 'pack-tombstone')];
  },
};

/** A closed-beta feature toggle that admits the subject and that they saved last
 *  (`betaCohort` + `updatedBy`, ADR 1182 P4b). The rows are host-global and the
 *  eraser takes the person out of every cohort, so there is no second workspace.
 *  The toggle id carries the probe (the export lists it as `featureId`). */
export const featureToggleSeed: PrivacySeed = {
  id: 'host-feature-toggle',
  owner: 'host',
  covers: ['feature-toggle'],
  otherTenant: false,
  async run(ctx) {
    const id = `prv5.${ctx.probe('feature-toggle')}`;
    await saveToggleConfig({ id, status: 'beta', bucketUnit: 'user', salt: id, betaCohort: [ctx.subject.userId] }, ctx.subject.userId);
    return [subjectEvidence(ctx, 'feature-toggle')];
  },
};

export const siteConfigSeed: PrivacySeed = {
  id: 'host-site-config',
  owner: 'host',
  covers: ['site-config'],
  otherTenant: false,
  async run(ctx) {
    await quiet();
    const c = await setSiteConfig({ enabled: true }, ctx.subject.userId);
    await quiet();
    return [mintedProbe('site-config', c.updatedAt)];
  },
};

/** The workspace's headless AI default, set by the subject (`updatedBy`). The
 *  default must point at a stored BYOK secret, which needs the KMS the harness
 *  configures in `beforeAll`. The model name is the probe (the export lists it). */
export const headlessAiDefaultSeed: PrivacySeed = {
  id: 'host-headless-ai-default',
  owner: 'host',
  covers: ['host:headlessAiDefault'],
  async run(ctx) {
    const { tenantId, userId } = ctx.subject;
    const ref = `prv5-${ctx.probe('headless-ref').slice(3, 15)}`;
    await setSecret(ref, 'sk-prv5-not-a-real-key', { tenantId });
    await setHeadlessAiDefault({ tenantId, actorId: userId }, { provider: 'google', model: ctx.probe('host:headlessAiDefault'), credentialRef: ref }, new Date().toISOString());
    return [subjectEvidence(ctx, 'host:headlessAiDefault')];
  },
};
