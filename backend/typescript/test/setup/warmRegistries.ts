/**
 * ADR 1237 P2 — warmReset.ts classes 9–16: the registries a warm worker puts back
 * before each file. A separate module so test/warm-pool-cold-routing.test.ts can
 * drive the same functions warmReset runs, without re-running warmReset itself.
 *
 * Every src import is dynamic: warmReset must load the feature registry first
 * (class 4), and this module is imported before that happens.
 */

/** Classes 10, 13 and 16: what each single-slot / append-only registration holds at worker
 *  start (after the feature registry import). Each returned function restores one. */
export async function captureWorkerStartRegistrations(): Promise<Array<() => void>> {
  const { __delegationLookupForTests, __keyIssuerLookupForTests, registerDelegationLookup, registerKeyIssuerLookup } = await import('../../src/host/delegatedSubject.js');
  const lookup = __delegationLookupForTests();
  const issuerLookup = __keyIssuerLookupForTests();
  return [
    () => { if (lookup) registerDelegationLookup(lookup); },
    () => { if (issuerLookup) registerKeyIssuerLookup(issuerLookup); },
    (await import('../../src/features/commerce/commerceService.js')).__snapshotOrderObservers(),
    (await import('../../src/host/evals/fixtureSuites.js')).__snapshotFixtureSuites(),
    (await import('../../src/host/agentToolProvider.js')).__snapshotAgentTools(), // class 13
    (await import('../../src/features/connections/providerRegistry.js')).__snapshotProviders(), // class 16
    (await import('../../src/host/externalCollaborators.js')).__snapshotCollaborationRegistry(), // class 18
  ];
}

/** Before every file after a warm worker's first. Returns the wiped registries it restored. */
export async function resetPerFileRegistries(workerStart: ReadonlyArray<() => void>): Promise<string[]> {
  const restored = (await import('../../src/host/testWipes.js')).__restoreTestWipes(); // class 9
  for (const restore of workerStart) restore(); // classes 10, 13, 16
  (await import('../../src/middleware/auth.js'))._resetOidcVerifier(); // class 11
  (await import('../../src/byok/kmsEncryption.js'))._resetKmsForTesting();
  (await import('../../src/host/hostExtPersistence.js')).__resetHostExtPersistence(); // class 12
  (await import('../../src/host/durable/durableKv.js'))._setDurableStorageForTesting(null);
  (await import('../../src/host/workflowsRegistry.js')).__resetWorkflowRegistryForTests();
  // Class 12 too: the knowledge backend the kb feature's boot installs over that storage.
  // Left set, enterprise-posture-hardening's no-boot ctx.knowledge read went into the
  // kb store and threw "host-ext persistence not initialized" instead of the empty /
  // demo result a fresh process gives (KickTodo #201 follow-up sweep, 2026-12-23).
  (await import('../../src/host/knowledgeSurface.js')).setKnowledgeBackend(null);
  // Class 11 too: the agent registry's storage-bound resolvers. Every app boot sets
  // them over the boot's storage (bootstrap/agentPackResolver.ts); after that file
  // closes its storage, a later file's registry miss called into the closed DB
  // ("The database connection is not open") instead of returning agent_not_found.
  const agents = await import('../../src/executor/agentRegistry.js');
  agents.setAgentPackResolver(null);
  agents.setAgentArchiveResolver(undefined);
  agents.setUserAgentRevisionResolver(undefined);
  (await import('../../src/host/inMemorySurfaces.js')).__resetInMemorySurfacesInit(); // class 14
  (await import('../../src/bootstrap/hostSurfaceRegistry.js')).__resetHostSurfaceRegistry();
  (await import('../../src/observability/costEmitter.js')).__resetCostRollupsForTests(); // class 15
  (await import('../../src/providers/dispatchMock.js')).resetMockPrograms(); // class 19
  (await import('../../src/features/publishing/publishingService.js')).__resetPublicReadCaches(); // class 20
  return restored;
}
