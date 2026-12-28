/**
 * WF-CONS-2 — a never-imported eraser must not read as `failed: 0`.
 *
 * `eraseSubject` reported `total: erasers.length` — a REGISTRATION-ORDER
 * artifact — against no expected set, and every caller's success test is
 * `failed === 0`. An eraser whose module was never imported contributed to
 * NEITHER number, so a never-registered feature was indistinguishable from a
 * cleanly-erased one: the subject's data stays and the operator is told the
 * erasure completed. `host/applyGrant.ts` was the LIVE instance — the one host
 * eraser registering at module scope, outside `hostSubjectErasers.ts`'s explicit
 * boot list, while the ADR 0464 coverage ledger claimed the two stores it owns
 * were covered by it.
 *
 * THREE LAYERS, because each closes a hole the others structurally cannot see:
 *
 *  1. SOURCE PIN — the manifest is re-derived here from every
 *     `registerSubjectEraser(` call site. Adding an eraser without adding a
 *     manifest entry fails. This catches manifest drift, and nothing else.
 *  2. BOOT PIN — a REAL `createApp()` boot, asserted against the manifest. This
 *     is the layer source-scanning cannot provide: an eraser present in source
 *     but never IMPORTED is invisible to (1) and fails here. The assessment's
 *     exact words: "No test asserts a real `createApp` boot yields the expected
 *     eraser count."
 *  3. RUNTIME — `eraseSubject` returns `missing` and counts it in `failed`, so
 *     a gap that somehow reaches production is a typed failure on the DSAR
 *     rather than a silent success.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
// ADR 1031 P2 — the manifest is the host set ∪ composed features' declared erasers.
import { expectedSubjectErasers, classifySubjectErasers, EXPECTED_SUBJECT_ERASERS, RESIDUAL_SUBJECT_ERASERS } from '../src/host/subjectEraserManifest.js';
import { featureSubjectErasers } from '../src/host/featureContributions.js';
import {
  registeredSubjectEraserIds, missingSubjectErasers, excludedSubjectErasers, registerSubjectEraser, __isSyntheticEraserRegistry,
} from '../src/host/subjectErasure.js';
import { BUILD_EXCLUDED_SUBJECT_ERASERS } from '../src/host/subjectEraserExclusions.js';
import { stripComments } from './helpers/stripComments.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';


const SRC = join(__dirname, '..', 'src');

// The REAL boot, once, at FILE level: LAYER 2 asserts against it and LAYER 3
// needs it (`live.length > 50`). It used to sit in LAYER 2's describe-level
// `beforeAll`, so `--sequence.shuffle` (which reorders describe blocks) could
// run LAYER 3 un-booted and red it (grade-tests wave 61).
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const { createApp } = await import('../src/index.js');
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.includes('__tests__')) out.push(p);
  }
  return out;
}

/** Every `registerSubjectEraser(<name>)` id declared in source. */
function idsFromSource(): Set<string> {
  const out = new Set<string>();
  const RE = /registerSubjectEraser\(\s*(?:async\s+function\s+)?([A-Za-z_$][\w$]*)/g;
  for (const file of walk(SRC)) {
    const src = stripComments(readFileSync(file, 'utf8'));
    if (file.endsWith(join('host', 'subjectErasure.ts'))) continue; // the definition, not a registration
    for (const m of src.matchAll(RE)) out.add(m[1]!);
  }
  return out;
}

/** The `features/<dir>` holding each eraser's registration (`HOST` outside
 *  `features/`). This is the unit the build's reachability rule works in. */
function registeringDirs(): Map<string, string> {
  const out = new Map<string, string>();
  const RE = /registerSubjectEraser\(\s*(?:async\s+function\s+)?([A-Za-z_$][\w$]*)/g;
  for (const file of walk(SRC)) {
    if (file.endsWith(join('host', 'subjectErasure.ts'))) continue;
    const parts = relative(SRC, file).split(sep);
    const dir = parts[0] === 'features' && parts.length >= 3 ? parts[1]! : 'HOST';
    for (const m of stripComments(readFileSync(file, 'utf8')).matchAll(RE)) out.set(m[1]!, dir);
  }
  return out;
}

describe('WF-CONS-2 — the subject-eraser expected set', () => {
  it('LAYER 1: the manifest equals what source declares (it cannot drift silently)', () => {
    const derived = idsFromSource();
    // Non-vacuity FIRST: a broken walker or regex would make both sides empty
    // and the equality below would pass over nothing.
    // Floor = the MEASURED population (113 registrations, wave 61), not a round
    // number far below it: a scan that silently lost files would pass 70.
    expect(derived.size, 'the source scan must find the real population').toBeGreaterThanOrEqual(113);
    expect(derived.has('eraseSubjectApplyGrants'), 'the LIVE instance this finding named').toBe(true);
    expect(derived.has('eraseSalesCommissionsSubject'), 'the eraser that had to be NAMED to be visible').toBe(true);
    expect([...derived].sort()).toEqual([...expectedSubjectErasers()].sort());
  });

  it('LAYER 1c: an exporter or export exemption names only erasers of its own feature directory or host ones', () => {
    // ADR 1170 / ADR 1237 `erasers-have-exporters` compares REGISTERED erasers
    // with REGISTERED exporters. On a distribution build an eraser is `excluded`
    // only when no module of its feature directory is bundled (ADR 0586 D6
    // correction), so its same-directory exporter is absent too and the rule stays
    // consistent. A host exporter mirroring a feature eraser, or one feature
    // mirroring another's, would break that.
    const dirs = registeringDirs();
    const MIR = /registerSubjectExporter\(\s*([A-Za-z_$][\w$]*)\s*,\s*\{\s*mirrors:\s*\[([^\]]*)\]/g;
    const EX = /declareSubjectExportExempt\(\s*'([^']+)'/g;
    const cross: string[] = [];
    let checked = 0;
    for (const file of walk(SRC)) {
      if (file.endsWith(join('host', 'subjectExport.ts'))) continue;
      const parts = relative(SRC, file).split(sep);
      const declarer = parts[0] === 'features' && parts.length >= 3 ? parts[1]! : 'HOST';
      const src = stripComments(readFileSync(file, 'utf8'));
      const named: string[] = [];
      for (const m of src.matchAll(MIR)) named.push(...m[2]!.split(',').map((t) => t.trim().replace(/['"]/g, '')).filter(Boolean));
      for (const m of src.matchAll(EX)) named.push(m[1]!);
      for (const id of named) {
        checked += 1;
        const owner = dirs.get(id) ?? 'HOST';
        if (owner !== 'HOST' && owner !== declarer) cross.push(`${id} (registered in features/${owner}) named by ${declarer} in ${relative(SRC, file)}`);
      }
    }
    expect(checked, 'the scan must find the exporters').toBeGreaterThanOrEqual(150);
    expect(cross).toEqual([]);
  });

  it('the registry refuses an ANONYMOUS eraser (unreportable + manifest-invisible)', () => {
    expect(() => registerSubjectEraser(Object.defineProperty(async () => {}, 'name', { value: '' })))
      .toThrow(/NAMED/);
  });
});

describe('WF-CONS-2 — LAYER 2: a real boot registers every expected eraser', () => {
  it('nothing in the manifest is missing after createApp()', () => {
    // NON-VACUITY: `missingSubjectErasers()` returns [] unconditionally once a
    // test seam has emptied the registry. If anything in this file (or a future
    // edit to it) reset the registry, the assertion below would pass over
    // nothing at all — which is the exact vacuity shape WF-CONS-10 names.
    expect(__isSyntheticEraserRegistry(), 'this suite must assert against the REAL boot registry').toBe(false);
    // The whole point: an eraser declared in source but never IMPORTED reaches
    // this assertion and no other. Before this existed, `applyGrant`'s
    // module-scope registration could have been dropped by any import-graph
    // change and the fan-out would still have reported `failed: 0`.
    expect(missingSubjectErasers()).toEqual([]);
    const live = new Set(registeredSubjectEraserIds());
    for (const id of expectedSubjectErasers()) expect(live.has(id), `${id} was never registered at boot`).toBe(true);
  });

  it('the live registry declares no eraser the manifest does not know about', () => {
    // The other direction: an eraser added at runtime (or by a module the
    // manifest was never updated for) is an UNTRACKED erasure, which is a
    // different problem from a missing one but is equally invisible.
    const expected = expectedSubjectErasers();
    const unexpected = registeredSubjectEraserIds().filter((id) => !expected.has(id));
    expect(unexpected).toEqual([]);
  });
});

/**
 * ADR 1182 P4b (MAN-9) — a catalog declaration that says `erasure: 'eraser'`
 * names WHICH eraser, and that eraser is registered at this boot. Before this,
 * `erasure: 'eraser'` was a claim no test could check against the manifest.
 * Most declarations do not name one yet: their count only goes down, and each
 * one named must come from evidence (an ERASED entry in an erasure coverage
 * test, or the eraser's own source), never from the owner's feature folder.
 * Red when: a declaration names an eraser that is not registered at boot, or
 * the count of `eraser` declarations with no name rises.
 */
const UNNAMED_ERASER_CEILING = 0;

describe('ADR 1182 P4b — catalog declarations name a registered eraser', () => {
  it('every eraser a declaration names is registered at boot', () => {
    expect(__isSyntheticEraserRegistry(), 'this suite must assert against the REAL boot registry').toBe(false);
    const live = new Set(registeredSubjectEraserIds());
    const named = buildDataCatalog().entries.flatMap((e) => (e.declaration?.eraser ? [[e.namespace, e.declaration.eraser] as const] : []));
    // NON-VACUITY: the 37 named in P4b's first step, among them the corrected toggle store.
    expect(named.length).toBeGreaterThanOrEqual(37);
    expect(named).toContainEqual(['feature-toggle', 'eraseFeatureToggleSubject']);
    // Batch three (channel ingress, WhatsApp, KB, assistant, commerce): one per feature.
    for (const pair of [['channel-ingress:reply', 'eraseChannelIngressSubject'], ['whatsapp:dispatch-sid', 'eraseWhatsAppSubject'], ['kb:veccache', 'eraseKbSubject'], ['assistant:meeting', 'eraseAssistantSubject'], ['commerce:saved-pm', 'eraseCommerce']] as const) expect(named).toContainEqual(pair);
    // Batch four (campaign intel and playbooks, priority matrix, job search, campaign brief, email, team ledger): one per eraser.
    for (const pair of [['campaign-intel:utm-alias', 'eraseCampaignIntelSubject'], ['campaign-playbooks:rollout', 'eraseCampaignPlaybooksSubject'], ['priority:score-change', 'eraseSubjectPriorityMatrix'], ['job-search:campaign-day', 'eraseSubjectCampaignDays'], ['campaign-brief:targeting-pack', 'eraseCampaignBriefSubject'], ['email:engagement-by-contact', 'emailEraser'], ['email:settings', 'eraseEmailSettingsSubject'], ['team-ledger:suggester-queue', 'eraseSuggesterQueueSubject']] as const) expect(named).toContainEqual([...pair]);
    // Batch five (brand, creative briefs, strategy, podcasts, CMS, media, production, discovery, prompts): one per eraser.
    for (const pair of [['brand:workspace-identity', 'eraseBrandSubject'], ['creative-briefs:grounding-settings', 'eraseCreativeBriefsSubject'], ['strategy:revision', 'eraseSubjectStrategy'], ['podcast-speaker-profile', 'erasePodcastsSubject'], ['cms:pageversion', 'eraseCmsSubject'], ['media:collection', 'eraseMediaSubject'], ['production:vendor', 'eraseProductionSubject'], ['discovery:merch-rule', 'eraseDiscoverySubject'], ['prompts:entry-version', 'eraseSubjectPromptEntries']] as const) expect(named).toContainEqual(pair);
    // Batch ten (the last three: the replay eligibility attestation through eraseReplayMemberSubject, and the campaign and its version snapshots through eraseCampaignVariantSetSubject -> eraseCampaignAuthor).
    for (const pair of [['analytics:replay-org-eligibility', 'eraseReplayMemberSubject'], ['campaign-orchestration:campaign', 'eraseCampaignVariantSetSubject'], ['campaign-orchestration:campaignversion', 'eraseCampaignVariantSetSubject']] as const) expect(named).toContainEqual([...pair]);
    // Batch nine (44 src/host stores, collab ones through the collaborator erase hooks: access control, approvals, canvas, chat, evals, kanban, scheduler, subject memory, workflows; and 7 feature stores: manual tests, kb enrich cache, goals, marketplace reviews, org invites, users, notebook summaries).
    for (const pair of [['autonomy:veto', 'eraseAutonomyPolicySubject'], ['collab:attachment', 'eraseExternalCollaboratorSubject'], ['experiments:experiment', 'eraseExperimentCreatorSubject'], ['access-members', 'eraseSubjectAccessControl'], ['approval', 'eraseApprovals'], ['chat:conversation', 'eraseSubjectConversations'], ['kanban:card', 'eraseSubjectKanban'], ['scheduler:job', 'eraseSubjectSchedules'], ['subject-memory:note', 'eraseSubjectMemory'], ['compensation:obligation', 'eraseCompensation'], ['users:user', 'userEraser'], ['kb:enrichcache', 'eraseKbSubject'], ['marketplace:review', 'eraseMarketplaceSubject'], ['twin-grant', 'eraseSubjectTwinGrants'], ['workflow:revision', 'eraseSubjectWorkflowRevisions']] as const) expect(named).toContainEqual([...pair]);
    // Batch eight (single-store features: UCP purchases, voice, notifications, proposals, comments, promotions, WhatsApp attestations, social posts, CMS experiments, scheduled chats, capability firewall, funnels, and 24 more).
    for (const pair of [['commerce:ucp-purchase', 'eraseSubjectUcpPurchases'], ['voice:session', 'eraseSubjectVoiceSessions'], ['notifications:prefs', 'eraseNotificationPreferencesSubject'], ['proposals', 'eraseSubjectProposals'], ['comments:thread', 'commentsEraser'], ['promotions:promo', 'erasePromotions'], ['whatsapp:attestation', 'eraseWhatsAppAttestationSubject'], ['social:post', 'eraseSocialPublishingSubject'], ['cms:pageexperiment', 'eraseCmsSubject'], ['schedchat:config', 'eraseScheduledChatsSubject'], ['capability-firewall:rules', 'eraseCapabilityFirewallSubject'], ['funnels:funnel', 'eraseFunnelsSubject']] as const) expect(named).toContainEqual([...pair]);
    // Batch seven (builder pair, commissions, campaign variant sets, dashboard, projects, ambient work graph, journeys, commerce connect, computer use, creative video, developer keys, profiles, settings, campaign connectors): one per feature.
    for (const pair of [['builder-pair:room', 'eraseBuilderPairSubject'], ['commissions:deal-claim', 'eraseSalesCommissionsSubject'], ['campaign-orchestration:variantset', 'eraseCampaignVariantSetSubject'], ['dashboardnote', 'eraseDashboard'], ['projects:project', 'eraseSubjectProjects'], ['ambient-work-graph:pause', 'eraseAmbientWorkGraphSubject'], ['campaign-journeys:send-policy', 'eraseJourneySendPolicySubject'], ['commerce-connect:paid-listing', 'eraseCommerceConnectSubject'], ['computer-use:session', 'eraseComputerUseSubject'], ['creative-video:likeness-consent', 'eraseCreativeVideoSubject'], ['devkey:record', 'eraseDeveloperKeysForSubject'], ['devkey:policy', 'eraseDeveloperKeysForSubject'], ['profiles:ws-share', 'eraseWorkspaceShare'], ['settings:user-prefs', 'eraseSettingsSubject'], ['campaign-connectors:conversion', 'eraseCampaignConversions']] as const) expect(named).toContainEqual([...pair]);
    // Batch six (analytics, CDP, Claude Code, connections, territories, consent, documents, forms, sharing): one per feature.
    for (const pair of [['analytics:replay-subject', 'eraseSubjectReplays'], ['cdp:visitor-event-of', 'eraseCdpCollectedEvents'], ['claude-code:terminal', 'eraseClaudeCodeSubjectKey'], ['connections:pairing', 'eraseSubjectConnections'], ['crm:territory-rule', 'eraseSubjectTerritories'], ['consent:record', 'consentSubjectEraser'], ['documents:version', 'eraseDocumentSubject'], ['forms:submission', 'eraseFormsSubject'], ['sharing:verify-code', 'eraseSharingRecipientSubject']] as const) expect(named).toContainEqual([...pair]);
    expect(named.filter(([, id]) => !live.has(id)).map(([ns, id]) => `${ns}: ${id}`), 'a declaration names an eraser this boot never registered').toEqual([]);
  });

  it('the eraser manifest is the catalog-named erasers plus the listed residuals, each with its reason', () => {
    // ADR 1182 P4b, the derivation. Red when: an eraser a declaration names is not in
    // EXPECTED_SUBJECT_ERASERS, a listed eraser is neither catalog-named nor a residual,
    // or a residual is now named by a declaration (remove it: the list only shrinks).
    const features = featureSubjectErasers();
    const named = new Set(buildDataCatalog().entries.flatMap((e) => (e.declaration?.eraser && !features.includes(e.declaration.eraser) ? [e.declaration.eraser] : [])));
    expect(named.size, 'NON-VACUITY: the catalog names most of the manifest').toBeGreaterThanOrEqual(150);
    for (const [id, reason] of RESIDUAL_SUBJECT_ERASERS) expect(reason.length, `${id} needs a reason`).toBeGreaterThan(40);
    expect([...RESIDUAL_SUBJECT_ERASERS.keys()].filter((id) => named.has(id)), 'a residual a declaration now names: remove it from RESIDUAL_SUBJECT_ERASERS').toEqual([]);
    const derived = new Set([...named, ...RESIDUAL_SUBJECT_ERASERS.keys()]);
    expect([...derived].filter((id) => !EXPECTED_SUBJECT_ERASERS.has(id)).sort(), 'derived but not in EXPECTED_SUBJECT_ERASERS').toEqual([]);
    expect([...EXPECTED_SUBJECT_ERASERS].filter((id) => !derived.has(id)).sort(), 'in EXPECTED_SUBJECT_ERASERS but no declaration names it and it is no listed residual').toEqual([]);
  });

  it('the number of eraser declarations that name no eraser only goes down', () => {
    const unnamed = buildDataCatalog().entries.filter((e) => e.declaration?.erasure === 'eraser' && !e.declaration.eraser).length;
    expect(unnamed, `lower UNNAMED_ERASER_CEILING to ${unnamed}`).toBeLessThanOrEqual(UNNAMED_ERASER_CEILING);
  });
});

describe('WF-CONS-2 — LAYER 3: a missing eraser is a TYPED FAILURE on the DSAR itself', () => {
  it('eraseSubject counts and NAMES an expected-but-unregistered eraser', async () => {
    // A real (non-synthetic) registry with exactly one manifest entry removed is
    // the production shape of this defect: the module was never imported. Built
    // by monkey-patching the manifest rather than the registry, because
    // `__resetSubjectErasers()` would mark the registry synthetic and suppress
    // the very check under test.
    const { EXPECTED_SUBJECT_ERASERS: manifest } = await import('../src/host/subjectEraserManifest.js');
    const { eraseSubject, registeredSubjectEraserIds: liveIds } = await import('../src/host/subjectErasure.js');
    const live = liveIds();
    expect(live.length, 'this case needs the REAL boot registry').toBeGreaterThan(50);

    const ghost = '__eraserThatWasNeverImported';
    (manifest as Set<string>).add(ghost);
    try {
      const out = await eraseSubject('t-missing-eraser', 'nobody');
      expect(out.missing).toEqual([ghost]);
      // It COUNTS — on `origin/main` a never-registered eraser contributed to
      // neither `total` nor `failed`, so `failed === 0` and the operator was
      // told the erasure completed.
      expect(out.failed).toBe(1);
      // …and it is NAMED, so the operator has something to escalate with, and
      // distinguishable from an eraser that ran and threw.
      expect(out.failedFeatures.some((f) => f.includes(ghost) && f.includes('never registered'))).toBe(true);
      // The denominator does not shrink to hide it.
      expect(out.total).toBe(live.length + out.missing.length);
    } finally {
      (manifest as Set<string>).delete(ghost);
    }
  });
});

describe('ADR 0586 D6 correction — `excluded` comes from the build, never from composition', () => {
  const classify = (buildExcluded: Iterable<string>, live: ReadonlySet<string>) =>
    classifySubjectErasers({ expected: expectedSubjectErasers(), buildExcluded: new Set(buildExcluded), live });

  it('the default build excludes nothing: every manifest eraser is expected', () => {
    expect(BUILD_EXCLUDED_SUBJECT_ERASERS).toEqual([]);
    expect(Object.isFrozen(BUILD_EXCLUDED_SUBJECT_ERASERS)).toBe(true);
    expect(excludedSubjectErasers()).toEqual([]);
    expect(missingSubjectErasers()).toEqual([]);
  });

  it('an unregistered eraser on the build list is excluded; one NOT on it is still missing (WF-CONS-2 holds)', () => {
    // The build list names only erasers whose feature directory has no bundled
    // module (test/subject-eraser-build-exclusions.test.ts measures it). Anything
    // else that did not register is a failure, whatever the feature's composition.
    const live = new Set(registeredSubjectEraserIds());
    for (const id of ['eraseSubjectDealers', 'eraseSubjectTerritories', 'eraseCrmSubject', 'eraseSubjectCanvas']) {
      expect(live.delete(id), `${id} registers on the default build`).toBe(true);
    }
    const out = classify(['eraseSubjectDealers'], live);
    expect(out.excluded).toEqual(['eraseSubjectDealers']);
    // territories is left out of slim-proof's registry, but a host seeder bundles
    // its entities module, so the build never lists it: its absence is missing.
    expect(out.missing).toEqual(['eraseCrmSubject', 'eraseSubjectCanvas', 'eraseSubjectTerritories']);
  });

  it('a REGISTERED eraser is never excluded, even if the list names it', () => {
    const live = new Set(registeredSubjectEraserIds());
    const out = classify(['eraseSubjectDealers'], live);
    expect(out).toEqual({ missing: [], excluded: [] });
  });

  it('a feature TOGGLED OFF is bundled, so its eraser stays expected', () => {
    // whatsapp ships `status: 'off'`. A toggle never edits the bundle, so the
    // default build's (empty) list never names it: unregistered means missing.
    const live = new Set(registeredSubjectEraserIds());
    live.delete('eraseWhatsAppSubject');
    const out = classify(BUILD_EXCLUDED_SUBJECT_ERASERS, live);
    expect(out.missing).toEqual(['eraseWhatsAppSubject']);
    expect(out.excluded).toEqual([]);
  });

  it('eraseSubject reports excluded apart from failed, and does not count it', async () => {
    // Runtime path, against the real boot registry: a manifest eraser that never
    // registered and that the build list names.
    const { EXPECTED_SUBJECT_ERASERS: manifest } = await import('../src/host/subjectEraserManifest.js');
    const { eraseSubject } = await import('../src/host/subjectErasure.js');
    const { __setBuildExcludedSubjectErasersForTest } = await import('../src/host/subjectErasure.js');
    const ghost = '__eraserOfAnUnbundledFeature';
    (manifest as Set<string>).add(ghost);
    __setBuildExcludedSubjectErasersForTest([ghost]);
    try {
      const out = await eraseSubject('t-excluded-eraser', 'nobody');
      expect(out.excluded).toEqual([ghost]);
      expect(out.missing).toEqual([]);
      expect(out.failed).toBe(0);
      expect(out.failedFeatures.some((f) => f.includes(ghost))).toBe(false);
      expect(out.total).toBe(registeredSubjectEraserIds().length);
      // The access export carries the same build-measured list, so a person's
      // export says which features this build does not contain.
      const { exportSubject } = await import('../src/host/subjectExport.js');
      expect((await exportSubject('t-excluded-eraser', 'nobody')).excludedErasers).toEqual([ghost]);
    } finally {
      __setBuildExcludedSubjectErasersForTest(undefined);
      (manifest as Set<string>).delete(ghost);
    }
  });
});
