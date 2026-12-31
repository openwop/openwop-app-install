/**
 * ADR 1237 P2 — every test file that swaps modules runs in the COLD project.
 *
 * The backend lane runs most files in warm workers (`isolate: false`, one module
 * graph per worker). A `vi.mock` / `vi.doMock` / `vi.resetModules` /
 * `vi.importActual` file cannot share that graph: when the module it replaces was
 * already evaluated by an earlier file, the mock never takes effect and the file
 * tests the REAL module while believing it tests the mock (ADR 1237 E2:
 * adr0910-operator-sweep and adr1203-typed-table-parity both failed that way).
 *
 * Red when: a module-swapping file lands in the warm project (1); the scan stops
 * recognising one of the swapping APIs (2); the config stops wiring the scan into
 * the projects, or the warm project stops being isolate:false / the cold one
 * isolate:true (3).
 *
 * Cases 5–8 (2026-12-22, KickTodo report): a warm file that WIPES or REPLACES a
 * process-global registration must not take it away from later files in the worker.
 * Red when: a named `__reset*` helper stops recording what it cleared (5); the
 * restore warmReset runs before each file stops bringing back a latched
 * registration a wipe removed (6, the reproduction); the worker-start restore of
 * the delegation lookup, order observers or eval fixtures, or the per-file reset of
 * the KMS client and OIDC verifier, goes (7); voice-realtime stops removing its
 * probe tool (8).
 *
 * Cases 11–14 (2026-12-23). Red when: a tool an earlier file added stays live, or a
 * feature starts registering tools at import, which the restore would lose (11); a
 * builtin an earlier file replaced under its real id is not put back (12); the first
 * `initInMemorySurfaces` data dir, or the host.fs advertisement naming it, outlives
 * the file (13); cost an earlier file booked on a run id is added to a later file's
 * run of the same id (14).
 *
 * Cases 5b, 7e and 10b (2026-12-23, KickTodo #201). Red when: the kvAgeOut,
 * org-delete, canvas-delete or campaign-delete wipe stops recording what it cleared
 * (5b); the proofline harness stops forgetting its sabotage namespaces (7e); the
 * knowledge backend an earlier boot installed outlives the file (10b).
 *
 * Cases 15–16 (2026-12-23). Red when: a grant kind or default collaboration surface an
 * earlier file registered outlives it (15); a mock program left undrained does (16).
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MODULE_SWAP, coldTestFiles, handColdFiles, listTestFiles } from './setup/warmPool.js';
import { captureWorkerStartRegistrations, resetPerFileRegistries } from './setup/warmRegistries.js';
import { HAS_STEWARD_LANE } from './helpers/forkAware.js';
import { stripComments } from './helpers/stripComments.js';

const laneDir = join(import.meta.dirname, '..');

describe('ADR 1237 P2 — warm/cold routing', () => {
  it('1. every module-swapping test file is in the cold set, and the hand list names real files', () => {
    const all = listTestFiles(laneDir);
    expect(all.length).toBeGreaterThan(1000); // a floor: an empty scan cannot pass
    const cold = new Set(coldTestFiles(laneDir));
    const swapping = all.filter((f) => MODULE_SWAP.test(readFileSync(join(laneDir, f), 'utf8')));
    expect(swapping.length).toBeGreaterThan(100);
    expect(swapping.filter((f) => !cold.has(f))).toEqual([]);
    const known = new Set(all);
    // A hand-listed steward-lane file is absent from a white-label bundle (the zip strips
    // test/steward/; KickTodo 9c546ec67), so only there may it be missing. Upstream has the
    // lane, so every entry must still name a real file.
    const stripped = (f: string): boolean => !HAS_STEWARD_LANE && f.startsWith('test/steward/');
    expect(handColdFiles(laneDir).filter((f) => !known.has(f) && !stripped(f))).toEqual([]);
  });

  it('2. the scan recognises every module-swapping API, and not a bare mention', () => {
    // Built from parts, so this file does not itself match the scan and stays warm.
    const swapApis = ['mock', 'doMock', 'unmock', 'doUnmock', 'resetModules', 'importActual', 'importMock'];
    for (const call of swapApis.map((api) => `await vi.${api} ('x')`).concat(swapApis.map((api) => `vi.${api}("x")`))) {
      expect(MODULE_SWAP.test(call), call).toBe(true);
    }
    for (const benign of ['vi.fn()', 'vi.spyOn(a, "b")', 'vi.hoisted(() => 1)', 'vi.mocked(f)', 'const mock = 1']) {
      expect(MODULE_SWAP.test(benign), benign).toBe(false);
    }
  });

  it('3. vitest.config.ts runs the cold set cold and everything else warm', () => {
    const cfg = readFileSync(join(laneDir, 'vitest.config.ts'), 'utf8');
    // The config is read as text: importing it here would start a second pool.
    expect(cfg).toMatch(/const coldFiles = coldPool \? \[\] : coldTestFiles\(laneDir\);/);
    expect(cfg).toMatch(/name: 'warm',[\s\S]*?exclude: coldFiles,[\s\S]*?isolate: false,[\s\S]*?pool: recyclingForksPool\(\),[\s\S]*?setupFiles: \['test\/setup\/warmReset\.ts'\]/);
    expect(cfg).toMatch(/name: 'cold', include: coldFiles, isolate: true/);
  });

  it('4. the gate forces its pool: WARM, and cold only for the in-gate A/B; the config default stays cold (user decision 2026-12-19, reversing B)', () => {
    // A local `npm test` is unchanged: only OPENWOP_VITEST_POOL=warm opts in.
    const cfg = readFileSync(join(laneDir, 'vitest.config.ts'), 'utf8');
    expect(cfg).toMatch(/const coldPool = process\.env\.OPENWOP_VITEST_POOL !== 'warm';/);
    expect(cfg).toMatch(/export default coldPool\s*\? defineConfig\(base\)/);
    const ci = readFileSync(join(laneDir, '../../scripts/ci.sh'), 'utf8');
    const ciCode = ci.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    // #6690 review, still true: the gate FORCES the pool in every recording lane,
    // enforce included, so a caller's exported OPENWOP_VITEST_POOL never decides it.
    const exports = [...ciCode.matchAll(/^\s*export OPENWOP_VITEST_POOL=(.*)$/gm)].map((m) => m[1]);
    expect(exports).toEqual(['"$BE_POOL"']);
    // The default is warm, and the only other value is cold (the in-gate A/B's baseline).
    const pools = [...ciCode.matchAll(/^\s*BE_POOL=(.*)$/gm)].map((m) => m[1]);
    expect(pools).toEqual(['warm', 'cold']);
    // Every BE_POOL_ENV passes the same pool the block chose, never an empty env.
    const envs = [...ciCode.matchAll(/^\s*BE_POOL_ENV=\((.*)\)$/gm)].map((m) => m[1].split(' ')[0]);
    expect(envs).toEqual(['OPENWOP_VITEST_POOL=warm', 'OPENWOP_VITEST_POOL=cold']);
    const exportAt = ciCode.search(/^export OPENWOP_VITEST_POOL=/m);
    const lanesAt = ciCode.search(/^be_vitest_lanes /m);
    expect(exportAt).toBeGreaterThan(-1);
    expect(lanesAt).toBeGreaterThan(exportAt); // set before the backend lanes (and their recheck) run
    // ...and after the block that chooses the pool: an export above it would read an unset
    // BE_POOL, and the config's cold default would silently win (#7110 review).
    const lastPoolAt = Math.max(...[...ciCode.matchAll(/^\s*BE_POOL=/gm)].map((m) => m.index ?? -1));
    expect(exportAt).toBeGreaterThan(lastPoolAt);
    const lane = readFileSync(join(laneDir, '../../scripts/lib/proofline-ab-lane.sh'), 'utf8');
    expect(lane).toMatch(/OPENWOP_VITEST_POOL=warm OPENWOP_VITEST_EXCLUDE_LIST=/);
  });

  // The wipe helpers ADR 1237 P2 class 9 covers, by the key each records under.
  const WIPES = ['artifactTypes', 'crmRecordLifecycleHooks', 'retentionPurgers', 'runStartContributors', 'subjectErasers', 'subjectExporters', 'subjectKeyResolvers'];

  // Cold (the default pool), this file is a fresh process: the first import of the
  // feature graph takes longer than a test's timeout, so it happens here, registry
  // first (the production order, warmReset.ts class 4).
  beforeAll(async () => { await import('../src/features/index.js'); }, 180_000);

  it('5. every named wipe helper records what it cleared, and the restore puts it back', async () => {
    const { __restoreTestWipes } = await import('../src/host/testWipes.js');
    const erasure = await import('../src/host/subjectErasure.js');
    const exp = await import('../src/host/subjectExport.js');
    const art = await import('../src/host/artifactTypes.js');
    const { registerSlidesArtifactType } = await import('../src/features/slides/artifactTypes.js');
    __restoreTestWipes(); // nothing of an earlier file's is pending
    registerSlidesArtifactType();
    const read = () => ({
      erasers: erasure.registeredSubjectEraserIds(), resolvers: erasure.registeredSubjectKeyResolverNames(),
      exporters: exp.registeredSubjectExporterIds(), types: art.listArtifactTypes().map((t) => t.artifactTypeId),
    });
    const before = read();
    expect(before.types).toContain('canvas.slides'); // not vacuous
    erasure.__resetSubjectErasers();
    erasure.__resetSubjectKeyResolvers();
    exp.__resetSubjectExporters();
    art.__resetArtifactTypes();
    (await import('../src/host/runStartContext.js')).__resetRunStartContributors();
    (await import('../src/host/retentionPurger.js')).__resetRetentionPurgers();
    (await import('../src/host/crmRecordLifecycle.js')).__resetCrmRecordLifecycleHooks();
    expect(read()).toEqual({ erasers: [], resolvers: [], exporters: [], types: [] });
    expect((await resetPerFileRegistries([])).sort()).toEqual(WIPES);
    expect(read()).toEqual(before);
  });

  it('6. the reproduction: a latched registration a wipe removed comes back for the next file', async () => {
    const art = await import('../src/host/artifactTypes.js');
    const { registerSlidesArtifactType } = await import('../src/features/slides/artifactTypes.js');
    const rsc = await import('../src/host/runStartContext.js');
    registerSlidesArtifactType();
    let on = true; // a probe contributor, inert once this case ends
    rsc.registerRunStartContributor(async function warmWipeProbe(ctx) { return on && ctx.tenantId === 'warm-wipe-probe' ? { warmWipeProbe: 1 } : {}; });
    const stamped = async () => (await rsc.stampRunStartContext({}, { tenantId: 'warm-wipe-probe' } as never)).warmWipeProbe;
    expect(await stamped()).toBe(1);
    // File A (artifact-types.test, dispatch-outbox.test, …) wipes.
    art.__resetArtifactTypes();
    rsc.__resetRunStartContributors();
    // Still file A, or a later file's boot: the latch says "done", so nothing comes back.
    registerSlidesArtifactType();
    expect(art.isRegisteredArtifactType('canvas.slides')).toBe(false);
    expect(await stamped()).toBeUndefined();
    // warmReset, before file B.
    await resetPerFileRegistries([]);
    expect(art.isRegisteredArtifactType('canvas.slides')).toBe(true);
    expect(await stamped()).toBe(1);
    on = false;
  });

  it('7. single-slot and append-only registrations return to their worker-start value; KMS and OIDC are rebuilt', async () => {
    await import('../src/features/developer-keys/apiKeyService.js'); // registers the real delegation lookup at import
    const ds = await import('../src/host/delegatedSubject.js');
    const commerce = await import('../src/features/commerce/commerceService.js');
    const fx = await import('../src/host/evals/fixtureSuites.js');
    const kms = await import('../src/byok/kmsEncryption.js');
    const real = ds.__delegationLookupForTests();
    const issuerOf = ds.__keyIssuerLookupForTests();
    expect(real).toBeTypeOf('function');
    const counts = commerce.__orderObserverCounts();
    vi.stubEnv('OPENWOP_CONFORMANCE_EVAL_FIXTURES', 'true');
    const fixtures = fx.listFixtureSuiteIds();
    const workerStart = await captureWorkerStartRegistrations();
    // An earlier file (chan-f1-broker-presence, order-concurrent-writes, adr0977-rfc0244-eval-counter):
    ds.registerDelegationLookup(async () => null);
    ds.registerKeyIssuerLookup(async () => null);
    commerce.registerOrderPaidObserver(async () => {});
    commerce.registerOrderRefundObserver(async () => {});
    fx.registerFixtureSuite('warm-pool-probe', { id: 'warm-pool-probe' } as never);
    kms.configureKmsClient({} as never);
    expect(fx.listFixtureSuiteIds()).toContain('warm-pool-probe');
    await resetPerFileRegistries(workerStart);
    expect(ds.__delegationLookupForTests()).toBe(real);
    expect(ds.__keyIssuerLookupForTests()).toBe(issuerOf);
    expect(commerce.__orderObserverCounts()).toEqual(counts);
    expect(fx.listFixtureSuiteIds()).toEqual(fixtures);
    expect(kms.isKmsConfigured()).toBe(false);
    vi.unstubAllEnvs();
    // The OIDC verifier is private; its reset is read from the module warmReset runs.
    expect(readFileSync(join(laneDir, 'test/setup/warmRegistries.ts'), 'utf8')).toMatch(/^\s*\(await import\('\.\.\/\.\.\/src\/middleware\/auth\.js'\)\)\._resetOidcVerifier\(\);/m);
    expect(readFileSync(join(laneDir, 'test/setup/warmReset.ts'), 'utf8')).toMatch(/^\s*await resetPerFileRegistries\(base\.restore\);/m);
  });

  it('7b. the agent registry\u2019s storage-bound resolvers are uninstalled, so a miss is not found, not a closed-DB fault', async () => {
    const agents = await import('../src/executor/agentRegistry.js');
    const reg = agents.getAgentRegistry();
    reg._resetForTest();
    const closed = async (): Promise<never> => { throw new TypeError('The database connection is not open'); };
    // An earlier file's boot (bootstrap/agentPackResolver.ts) over storage it then closed:
    agents.setAgentPackResolver(closed);
    agents.setAgentArchiveResolver(closed);
    agents.setUserAgentRevisionResolver(closed);
    await expect(reg.resolve('acme.agents.absent')).rejects.toThrow(/database connection/); // not vacuous
    await resetPerFileRegistries([]);
    expect(await reg.resolve('acme.agents.absent')).toBeNull();
    expect(await reg.resolve('acme.agents.absent', undefined, '1.0.0')).toBeNull();
  });

  it('5b. the import-time registries a wipe empties come back: kvAgeOut, org-delete, canvas and campaign delete hooks', async () => {
    // KickTodo #201 gates 2 and 3: after size-retention-ttl cleared the kvAgeOut lane,
    // managed-plan-counter-retention and adr0951-p1-heatmaps found nothing aged out.
    const kv = await import('../src/host/kvAgeOut.js');
    const acs = await import('../src/host/accessControlService.js');
    const canvas = await import('../src/host/canvasLifecycle.js');
    const campaign = await import('../src/host/campaignLifecycle.js');
    await resetPerFileRegistries([]); // nothing of an earlier case's is pending
    // The real registrations, made at module import by the feature graph beforeAll loaded.
    const read = async () => ({
      kv: kv.__listKvAgeOutForTest().map((r) => r.id).sort(),
      org: acs.listOrgDeletedHooks().map((h) => h.id).sort(),
      canvas: canvas.__canvasLifecycleHookKeysForTests(),
      campaign: campaign.__campaignLifecycleHookKeysForTests(),
    });
    const before = await read();
    for (const [k, v] of Object.entries(before)) expect(v.length, k).toBeGreaterThan(0); // not vacuous
    kv.__clearKvAgeOutForTest();
    acs.__resetOrgDeletedHooksForTests();
    canvas.__resetCanvasLifecycleHooks();
    campaign.__resetCampaignLifecycleHooks();
    expect(await read()).toEqual({ kv: [], org: [], canvas: [], campaign: [] });
    expect((await resetPerFileRegistries([])).sort()).toEqual(['campaignLifecycleHooks', 'canvasLifecycleHooks', 'kvAgeOut', 'orgDeletedHooks']);
    expect(await read()).toEqual(before);
  });

  it('7e. a probe namespace a test declares can be forgotten, and the proofline harness forgets its two', async () => {
    // KickTodo #201 gate 2: proofline's sabotage witness stayed in the catalog, and
    // adr1227-privacy-end-to-end case 9 found a PII namespace with no seed.
    const dc = await import('../src/host/dataCatalog.js');
    const he = await import('../src/host/hostExtPersistence.js');
    const ns = 'warm-pool-probe:catalog';
    new he.DurableCollection<{ id: string; tenantId: string }>(ns, (r) => r.id, undefined, (r) => r.tenantId);
    dc.declareCollection(ns, { owner: 'warm-pool-probe', description: 'a probe', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 } });
    expect(dc.declaredCollectionNamespaces()).toContain(ns); // not vacuous
    expect(he.registeredHostExtNamespaces()).toContain(ns);
    dc.__undeclareCollectionForTests(ns);
    he.__forgetHostExtCollectionForTests(ns);
    expect(dc.declaredCollectionNamespaces()).not.toContain(ns);
    expect(he.registeredHostExtNamespaces()).not.toContain(ns);
    expect(he.hostExtCollectionProbe(ns)).toBeNull();
    const harness = readFileSync(join(laneDir, 'test/proofline/probeHarness.ts'), 'utf8');
    expect(harness).toMatch(/\} finally \{\s*for \(const ns of \[WITNESS, ORG_WITNESS\]\) \{ __undeclareCollectionForTests\(ns\); __forgetHostExtCollectionForTests\(ns\); \}/);
  });

  it('8. voice-realtime removes its probe tool, which schema-read-exemption-completeness would count', () => {
    const text = readFileSync(join(laneDir, 'test/voice-realtime.test.ts'), 'utf8');
    expect(text).toMatch(/^\s*__unregisterFeatureAgentTool\(RTV3_TOOL\);/m);
  });

  it('8b. no test file replaces process.env: os.tmpdir() would ignore every later stubEnv in the worker', async () => {
    const { restoreEnv } = await import('./helpers/restoreEnv.js');
    const saved = { ...process.env };
    const env = process.env;
    process.env.TMPDIR = join(laneDir, 'warm-env-probe');
    process.env.WARM_ENV_PROBE = '1';
    expect(tmpdir(), 'control: node reads the live environment').toBe(join(laneDir, 'warm-env-probe'));
    restoreEnv(saved);
    expect(process.env).toBe(env);
    expect({ ...process.env }).toEqual(saved);
    expect(tmpdir()).not.toBe(join(laneDir, 'warm-env-probe'));
    const files = (readdirSync(join(laneDir, 'test'), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(1000); // a floor: an empty scan cannot pass
    expect(files.filter((f) => /^[^'"`\n]*\bprocess\.env\s*=(?!=)/m.test(stripComments(readFileSync(join(laneDir, 'test', f), 'utf8'))))).toEqual([]);
  }, 60_000); // reads every test file: a full gate on the CI VM went past the default 15 s

  it('9. the per-file warm reset drops the storage an earlier boot gave the managed provider', () => {
    // Read as text: importing warmReset.ts here would run it inside this file.
    const reset = stripComments(readFileSync(join(laneDir, 'test/setup/warmReset.ts'), 'utf8'));
    expect(reset).toMatch(/managedProvider\.js'\)\)\.__resetManagedProviderForTests\(\);/);
  });

  it('10. a file starts with no storage bound and no workflow registered, as in a fresh process', async () => {
    const hostExt = await import('../src/host/hostExtPersistence.js');
    const workflows = await import('../src/host/workflowsRegistry.js');
    const durableKv = await import('../src/host/durable/durableKv.js');
    const { tryDurableStorage } = await import('../src/host/durable/durableStore.js');
    const { openStorage } = await import('../src/storage/index.js');
    // What an earlier file's boot leaves: both storage handles bound, and a seeded workflow.
    const storage = await openStorage('memory://');
    hostExt.initHostExtPersistence(storage);
    durableKv._setDurableStorageForTesting(storage);
    await workflows.registerWorkflowDurable({ workflowId: 'warm-leak-probe', nodes: [], edges: [] } as unknown as Parameters<typeof workflows.registerWorkflowDurable>[0]);
    expect(hostExt.isHostExtPersistenceInitialized(), 'control: host-ext is bound').toBe(true);
    workflows.__resetWorkflowRegistryForTests();
    expect(await workflows.getRegisteredWorkflowAsync('warm-leak-probe'), 'control: the durable store refills the cache').not.toBeNull();
    await resetPerFileRegistries([]);
    expect(hostExt.isHostExtPersistenceInitialized()).toBe(false);
    expect(tryDurableStorage()).toBeNull();
    expect(workflows.getRegisteredWorkflow('warm-leak-probe')).toBeUndefined();
    expect(await workflows.getRegisteredWorkflowAsync('warm-leak-probe')).toBeNull();
    await storage.close();
  });

  const probeTool = (name: string) => ({
    contentTrust: 'trusted' as const, contentOrigin: 'workspace' as const, effect: 'read' as const,
    def: { name, description: 'warm pool probe', inputSchema: { type: 'object' } },
    run: async () => ({ content: '{}' }),
  });

  it('10b. the knowledge backend an earlier boot installed is gone, so ctx.knowledge reads as in a fresh process', async () => {
    // KickTodo #201 follow-up sweep: enterprise-posture-hardening's no-boot read went into
    // the kb store through the backend an earlier file's boot left set.
    const ks = await import('../src/host/knowledgeSurface.js');
    const backend = { retrieve: async () => { throw new Error('host-ext persistence not initialized'); } };
    ks.setKnowledgeBackend(backend);
    expect(ks.getKnowledgeBackend(), 'control: a boot left a backend').toBe(backend);
    await resetPerFileRegistries([]);
    expect(ks.getKnowledgeBackend()).toBeNull();
  });

  it('10c. the public page-list memo an earlier file filled is gone, so a public list reads this file\'s own store', async () => {
    // adr1113-site-nav-links, two trains: `host-site` came from an earlier file's memo, without the new page.
    const { listPublicNav } = await import('../src/features/publishing/publishingService.js');
    const hostExt = await import('../src/host/hostExtPersistence.js');
    const durableKv = await import('../src/host/durable/durableKv.js');
    const { openStorage } = await import('../src/storage/index.js');
    const storage = await openStorage('memory://');
    hostExt.initHostExtPersistence(storage);
    durableKv._setDurableStorageForTesting(storage);
    const { createOrg } = await import('../src/host/accessControlService.js');
    const { orgId } = await createOrg({ tenantId: 'warm-memo', createdBy: 'warm-memo', name: 'Memo probe' });
    expect((await listPublicNav(orgId)).pages).toEqual([]);
    // The next file's store. The memo is read by the site's change number (ADR 1370), which
    // is the same in both, so only the reset makes the list ask this store for the org.
    const next = await openStorage('memory://');
    hostExt.initHostExtPersistence(next);
    durableKv._setDurableStorageForTesting(next);
    expect((await listPublicNav(orgId)).pages, 'control: in a store without the org, the memo still answers').toEqual([]);
    await resetPerFileRegistries([]);
    hostExt.initHostExtPersistence(next);
    durableKv._setDurableStorageForTesting(next);
    await expect(listPublicNav(orgId)).rejects.toThrow(/not found|No public|no such/i);
    await next.close();
    await storage.close();
  });

  it('11. an agent tool an earlier file registered is gone; a feature tool comes back when it is registered again', async () => {
    const tools = await import('../src/host/agentToolProvider.js');
    const { registerSlidesAgentTools } = await import('../src/features/slides/agentTools.js');
    const before = tools.builtinAgentToolIds();
    const workerStart = await captureWorkerStartRegistrations();
    // An earlier file: a boot's feature tools, and a probe (toc2cd11-tool-error-fence).
    registerSlidesAgentTools();
    const slides = tools.builtinAgentToolIds().filter((id) => !before.includes(id));
    tools.registerFeatureAgentTool(probeTool('openwop:warm-leak.probe'));
    expect(slides.length, 'control: the feature registered tools').toBeGreaterThan(0);
    expect(tools.builtinAgentToolIds(), 'control: the probe is live').toContain('openwop:warm-leak.probe');
    await resetPerFileRegistries(workerStart);
    expect(tools.builtinAgentToolIds()).toEqual(before);
    // The next file's boot: no latch keeps the feature's tools away.
    registerSlidesAgentTools();
    expect(tools.builtinAgentToolIds().filter((id) => !before.includes(id))).toEqual(slides);
    await resetPerFileRegistries(workerStart);
    // A tool registered at IMPORT by a module loaded after worker start would be lost for good.
    const src = join(laneDir, 'src');
    const registrars = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /(?:[tT]ools?|feature)\.ts$/.test(f) && !f.includes('__tests__'));
    expect(registrars.length).toBeGreaterThan(60); // a floor: an empty scan cannot pass
    expect(registrars.filter((f) => /^(?:void |await )?register\w*Tools?\(/m.test(readFileSync(join(src, f), 'utf8')))).toEqual([]);
  });

  it('12. a builtin tool an earlier file replaced under its real id is the real one again', async () => {
    const tools = await import('../src/host/agentToolProvider.js');
    const CODE_EXEC = 'openwop:feature.code-exec.nodes.run';
    const real = tools.builtinAgentTool(CODE_EXEC);
    expect(real?.contentOrigin).toBe('outside');
    const workerStart = await captureWorkerStartRegistrations();
    // An earlier file (adr0893-voice-session-authority) records calls under the real id.
    tools.registerFeatureAgentTool(probeTool(CODE_EXEC));
    expect(tools.builtinAgentTool(CODE_EXEC)?.contentOrigin, 'control: the recorder replaced it').toBe('workspace');
    await resetPerFileRegistries(workerStart);
    expect(tools.builtinAgentTool(CODE_EXEC)).toBe(real);
  });

  it('12b. a connection provider an earlier file registered is gone, and one it replaced is the real one again', async () => {
    const providers = await import('../src/features/connections/providerRegistry.js');
    const google = providers.getProvider('google');
    const before = providers.listProviders().map((p) => p.id);
    const workerStart = await captureWorkerStartRegistrations();
    // An earlier file (run-abort-signal) leaves its plaintext loopback peer registered.
    const peer = { ...google!, id: 'warm-leak-peer', mcpServer: { url: 'http://127.0.0.1:1', transport: 'http' as const } };
    providers.registerProvider(peer, { packName: 'warm-leak-pack' });
    providers.registerProvider({ ...google!, mcpServer: { url: 'http://127.0.0.1:2', transport: 'http' as const } });
    expect(providers.getProvider('warm-leak-pack#warm-leak-peer'), 'control: the peer is live').toBe(peer);
    await resetPerFileRegistries(workerStart);
    expect(providers.listProviders().map((p) => p.id)).toEqual(before);
    expect(providers.providerPackOwner('warm-leak-peer')).toBeNull();
    expect(providers.getProvider('google')).toBe(google);
  });

  it("13. the first file's data dir does not outlive it, nor does the host.fs advertisement that names it", async () => {
    const { initInMemorySurfaces, buildHostSurfaceBundle } = await import('../src/host/inMemorySurfaces.js');
    const { getHostSurface } = await import('../src/bootstrap/hostSurfaceRegistry.js');
    const first = mkdtempSync(join(tmpdir(), 'openwop-warm-a-'));
    const second = mkdtempSync(join(tmpdir(), 'openwop-warm-b-'));
    try {
      await resetPerFileRegistries([]);
      initInMemorySurfaces({ dataDir: first }); // an earlier file (campaign-grounding-policy)
      initInMemorySurfaces({ dataDir: second });
      expect(getHostSurface('host.fs')?.note, 'control: the first data dir sticks').toContain(first);
      await resetPerFileRegistries([]);
      expect(getHostSurface('host.fs')).toBeUndefined();
      expect(() => buildHostSurfaceBundle({ tenantId: 'warm-leak-probe' })).toThrow(/must be called before/);
      initInMemorySurfaces({ dataDir: second });
      expect(getHostSurface('host.fs')?.note).toContain(second);
    } finally {
      await resetPerFileRegistries([]);
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  });

  it('14. cost an earlier file booked on a run id does not reach a later run of the same id', async () => {
    const { applyCostRollup, snapshotCostRollup } = await import('../src/observability/costEmitter.js');
    await resetPerFileRegistries([]);
    applyCostRollup('r1', { 'openwop.cost.usd': 99 }); // an earlier file (workflow-fleet-insights)
    expect(snapshotCostRollup('r1')?.usd, 'control: the rollup is kept for the process').toBe(99);
    await resetPerFileRegistries([]);
    expect(snapshotCostRollup('r1')).toBeNull();
  });

  it('15. a collaboration surface an earlier file registered does not open a later file\u2019s orgs', async () => {
    const collab = await import('../src/host/externalCollaborators.js');
    const restore = await captureWorkerStartRegistrations();
    const open = { enabledFor: async () => true, orgOpen: async () => true };
    const kind = { featureId: null, actions: ['view' as const], exists: async () => true, project: async () => ({ title: 't', body: {} }), surface: open };
    collab.registerGrantResourceKind('warm-probe', kind); // an earlier file (adr1099-surface-switch-counts)
    expect(await collab.kindCollaborationOn('warm-probe', 't1'), 'control: the kind is live').toBe(true);
    await resetPerFileRegistries(restore);
    expect(await collab.kindCollaborationOn('warm-probe', 't1')).toBe(false);
    collab.registerDefaultCollaborationSurface(open); // an earlier file (adr1170-exporters-batch9)
    collab.registerGrantResourceKind('warm-probe', { ...kind, surface: undefined });
    expect(await collab.kindCollaborationOn('warm-probe', 't1'), 'control: the default surface is live').toBe(true);
    await resetPerFileRegistries(restore);
    const { surface: _none, ...bare } = kind;
    collab.registerGrantResourceKind('warm-probe', bare);
    expect(await collab.kindCollaborationOn('warm-probe', 't1')).toBe(false);
    await resetPerFileRegistries(restore);
  });

  it('16. a mock program an earlier file left undrained does not answer a later file', async () => {
    const { mockProgramCount, programMock } = await import('../src/providers/dispatchMock.js');
    programMock('gate', [{ content: 'left over' }]); // an earlier file
    expect(mockProgramCount(), 'control: the program is kept for the process').toBeGreaterThan(0);
    await resetPerFileRegistries([]);
    expect(mockProgramCount()).toBe(0);
  });
});
