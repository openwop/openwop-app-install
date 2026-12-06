/** Two real createApp instances, one durable SQLite. IPC is observation/close only. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PACK, CHAT, childProfile, closedTransport, fileHash, integer, layout, readCapsule, record, text,
} from './coreAiOutcomeFixture.js';
function send(message: Record<string, unknown>): void { assert(process.send); process.send(message); }
async function main(): Promise<void> {
  assert.equal(process.env.NODE_ENV, 'test');
  const [capsulePath, nonce, phase] = process.argv.slice(2);
  assert(capsulePath && nonce && (phase === 'old' || phase === 'fresh'));
  const capsule = readCapsule(capsulePath, nonce), p = layout(capsule.root);
  assert.equal(capsule.phase, phase === 'old' ? 'prepared' : 'old-exited');
  const launch = { ...process.env }; process.chdir(phase === 'old' ? p.oldHost : p.freshHost);
  const version = phase === 'old' ? '1.5.2' : '1.6.0';
  for (const [name, value] of Object.entries(childProfile(capsule.root, version))) process.env[name] = value;
  const transport = closedTransport(capsule.root, phase);
  const { testAuthSeamStartupError } = await import('../../src/routes/authTestSeam.js');
  assert.equal(testAuthSeamStartupError({ ...launch, OPENWOP_TEST_AUTH_ENABLED: 'true' }), null);
  const { packContentDigest } = await import('../../src/packs/packContentDigest.js');
  const { verifyInstalledPack } = await import('../../src/packs/registryInstaller.js');
  const directory = join(p.packDir, PACK);
  if (phase === 'old') assert.equal(existsSync(directory), false);
  else {
    assert.equal(capsule.phase, 'old-exited');
    if (capsule.phase !== 'old-exited') throw new Error('Missing actual old process close');
    assert.equal(packContentDigest(directory), capsule.oldDigest);
    assert.equal(record(JSON.parse(readFileSync(join(directory, 'pack.json'), 'utf8'))).version, '1.5.2');
    assert.equal(verifyInstalledPack(directory), null);
  }
  const { createApp } = await import('../../src/index.js');
  const app = await createApp({ port: 0, storageDsn: process.env.OPENWOP_STORAGE_DSN!,
    serviceName: 'core-ai-outcome', serviceVersion: '0.0.0', enableConsoleTracer: false });
  // Existing provider boundary: real tenant/ref-bound v3 envelope encryption,
  // with the SAME synthetic local wrapping key across these two cold hosts.
  // Normal signed-in BYOK HTTP admission and SQLite persistence stay unchanged.
  const { configureKmsClient, createLocalAesKmsClient } = await import('../../src/byok/kmsEncryption.js');
  configureKmsClient(createLocalAesKmsClient(Buffer.alloc(32, 29), 'test/core-ai-outcome'));
  const { __hostExtStorage } = await import('../../src/host/hostExtPersistence.js');
  const storage = __hostExtStorage(); assert(storage, 'Observe the actual createApp storage, never replace it');
  const { getNodeRegistry } = await import('../../src/executor/nodeRegistry.js');
  // The ordinary lazy resolver does the actual trust/load/registration. No aliases
  // or register calls, and no selected-module substitution by this observer.
  const module = await getNodeRegistry().resolve(CHAT); assert(module);
  assert.equal(module.typeId, CHAT); assert.equal(module.version, version);
  const origin = module.packOrigin; assert(origin);
  assert.equal(origin.tier, 'operator-trusted'); assert.equal(origin.packVersion, version);
  assert.equal(origin.entryUrl, pathToFileURL(join(directory, 'index.mjs')).href);
  assert.equal(verifyInstalledPack(directory), null);
  const { classifyPackDir } = await import('../../src/host/packTrust.js');
  const trust = classifyPackDir(directory); assert.equal(trust.dispatchable, true); assert.equal(trust.allowedByBreakGlass, undefined);
  const { isolationMode, resolveIsolationPlan } = await import('../../src/host/packIsolationPolicy.js');
  const { isSideEffectingNode, runtimeClassifiedNodes, indexSourceOutcomes } = await import('../../src/executor/sideEffects.js');
  const execute = module.execute, putInvocation = storage.putInvocation.bind(storage), claimInvocation = storage.claimInvocation.bind(storage), appendEvent = storage.appendEvent.bind(storage);
  let bodyEntries = 0, invocationWrites = 0, invocationClaims = 0, toolInvocationWrites = 0;
  const eventWrites: string[] = [];
  // Transparent call observers: original object and arguments/results retained.
  module.execute = (...args) => { bodyEntries++; return execute.call(module, ...args); };
  storage.putInvocation = (...args) => {
    invocationWrites++; const result = args[1];
    if (result !== null && typeof result === 'object' && 'kind' in result && result.kind === 'openwop-app.tool-result') toolInvocationWrites++;
    return putInvocation(...args);
  };
  storage.claimInvocation = (...args) => { invocationClaims++; return claimInvocation(...args); };
  storage.appendEvent = (...args) => { eventWrites.push(args[0].type); return appendEvent(...args); };
  const { getRevision } = await import('../../src/host/workflowRevisions.js');
  async function state(runIds: unknown = []) {
    assert(Array.isArray(runIds));
    const runs: Record<string, unknown> = {};
    for (const raw of runIds) {
      const id = text(raw), run = await storage!.getRun(id); assert(run);
      const events = await storage!.listEvents(id), effects = await storage!.listRunEffects(id);
      const records = await Promise.all(effects.map(async effect => ({ effect,
        result: await storage!.getInvocation({ runId: id, nodeId: effect.nodeId, attempt: effect.attempt, invocationId: effect.invocationId }),
        llmCacheKey: await storage!.getInvocationLlmCacheKey({ runId: id, nodeId: effect.nodeId, attempt: effect.attempt, invocationId: effect.invocationId }),
      })));
      const revisionHash = run.metadata?.definitionRevision;
      const revision = typeof revisionHash === 'string' ? await getRevision(run.workflowId, revisionHash) : null;
      runs[id] = { run, events, records, revision, outcomes: [...indexSourceOutcomes(events)].map(([nodeId, nth]) => ({ nodeId, nth: [...nth] })) };
    }
    const manifest = record(JSON.parse(readFileSync(join(directory, 'pack.json'), 'utf8')));
    assert(Array.isArray(manifest.nodes));
    const decl = manifest.nodes.map(record).find(n => n.typeId === CHAT); assert(decl);
    return { pid: process.pid, version, digest: packContentDigest(directory), manifestHash: fileHash(join(directory, 'pack.json')),
      entryHash: fileHash(join(directory, 'index.mjs')), markerValid: verifyInstalledPack(directory) === null,
      marker: record(JSON.parse(readFileSync(join(directory, '.openwop-installed.json'), 'utf8'))),
      selected: { typeId: module!.typeId, moduleVersion: module!.version, origin: module!.packOrigin,
        role: decl.role, sideEffecting: module!.sideEffecting ?? false, effective: isSideEffectingNode(CHAT, module),
        placement: resolveIsolationPlan({ mode: isolationMode(), origin: module!.packOrigin }),
        census: runtimeClassifiedNodes().get(CHAT) ?? null, sameObject: getNodeRegistry().get(CHAT) === module },
      bodyEntries, invocationWrites, invocationClaims, toolInvocationWrites, usageWrites: eventWrites.filter(type => type === 'provider.usage').length,
      toolEventWrites: eventWrites.filter(type => type === 'node.tool_call' || type === 'node.tool_result').length, requests: [...transport.requests], provider: [...transport.provider],
      unexpected: [...transport.unexpected], runs };
  }
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const address = server.address(); assert(address !== null && typeof address !== 'string');
  transport.allowOrigin('http://127.0.0.1:' + address.port);
  let closing = false;
  process.on('message', (value: unknown) => {
    void (async () => {
      const request = record(value), id = integer(request.id); assert.equal(request.nonce, nonce); assert.equal(closing, false);
      if (request.cmd === 'state') { send({ id, ok: true, state: await state(request.runIds) }); return; }
      assert.equal(request.cmd, 'exit'); closing = true; transport.beginClose();
      const failures: string[] = [];
      try { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
      catch (error) { failures.push('listener: ' + String(error)); }
      try { await storage.close(); } catch (error) { failures.push('storage: ' + String(error)); }
      // Keep the CLOSED boundary through both cleanup owners; restore even if
      // cleanup failed. A late attempt is an actual failing close receipt.
      if (transport.lateBlocked.length) failures.push('late blocked transport');
      if (transport.unexpected.length) failures.push('unexpected transport');
      try { transport.restore(); } catch (error) { failures.push('restore: ' + String(error)); }
      writeFileSync(join(capsule.root, phase + '-closed.json'), JSON.stringify({ phase, pid: process.pid,
        listenerClosed: !server.listening, storageCloseAttempted: true,
        lateBlocked: transport.lateBlocked, unexpected: transport.unexpected, failures }) + '\n', { flag: 'wx', mode: 0o600 });
      process.exit(failures.length ? 1 : 0);
    })().catch(error => { console.error(error); process.exit(1); });
  });
  send({ ready: true, nonce, phase, pid: process.pid, port: address.port, state: await state() });
}
main().catch((error: unknown) => { console.error(error); process.exit(1); });
