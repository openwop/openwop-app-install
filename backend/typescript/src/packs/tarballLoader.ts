/**
 * Pack tarball loader with SRI + Ed25519 signature verification.
 *
 * For the sample, packs live as plain directories on disk under
 * OPENWOP_PACK_DIR (default ./packs). Each pack has:
 *   - pack.json              (manifest per spec/v1/node-packs.md)
 *   - index.mjs              (runtime entrypoint exporting `nodes` map)
 *   - schemas/*.json         (optional)
 *   - signatures/<keyId>.sig (optional Ed25519 signature over pack.json)
 *
 * The verifyPackSignature helper takes a tarball path + public key
 * and asserts SRI + Ed25519 in the way real registries serve packs.
 * The bootstrap path uses loadPackFromManifest, which trusts on-disk
 * packs (best-effort — real impls require signed tarballs).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, verify as verifySig, KeyObject, createPublicKey } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readKeepUnsetConfig, readNodeDataFields, type NodeModule } from '../executor/types.js';
import { getNodeRegistry } from '../executor/nodeRegistry.js';
import { SuspendSignal } from '../executor/suspendSignal.js';
import { LeaseLostError, hasLostDispatchLease } from '../host/runEffectContext.js';
import { createLogger } from '../observability/logger.js';
import { isInstalledPack, verifyInstalledPack } from './registryInstaller.js';
import { classifyPackDir, type PackTrustVerdict } from '../host/packTrust.js';
import { packNodeEligibility } from '../host/packIsolationPolicy.js';
import { classifyUnbuiltPackNode, recordRuntimeFloorDecision } from '../executor/sideEffects.js';
import { claimNodePackImport, assertNodePackImportUnchanged } from './nodePackImportLifetime.js';

const log = createLogger('packs.tarballLoader');

interface PackManifest {
  name: string;
  version: string;
  nodes?: Array<{ typeId: string; version: string; role?: unknown; capabilities?: unknown; 'x-dataFields'?: unknown }>;
  runtime?: { format?: string; entry?: string };
  /** RFC 0072 §C capability declarations. ADR 0555 P1 reads this to decide
   *  isolation eligibility (`secrets.resolveInPack` ⇒ ineligible). */
  peerDependencies?: Record<string, unknown>;
  /** Optional signature metadata. When present, loadPackFromManifest verifies. */
  signature?: {
    /** Path to the public key file relative to the pack dir. */
    publicKeyPath: string;
    /** Path to the detached signature file relative to the pack dir. */
    signaturePath: string;
    /** Expected SRI integrity hash of the manifest contents. */
    integrity: string;
  };
}

/**
 * Load a pack from a directory containing pack.json + index.mjs and
 * register its node modules. Returns the first node module loaded —
 * callers iterate the registry for the rest.
 */
export async function loadPackFromManifest(packDir: string): Promise<NodeModule | null> {
  const manifestPath = join(packDir, 'pack.json');
  const manifestRaw = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestRaw.toString('utf-8')) as PackManifest;

  // Registry-installed packs carry a `.openwop-installed.json` trust
  // marker. Install-time verified the tarball SRI + Ed25519 signature
  // over `pack.json` bytes — re-verifying the legacy
  // `manifest.signature` (sha384-over-pack.json) would be both
  // redundant and use a different algorithm. We DO re-verify the
  // marker's content hashes on every load so post-install tampering
  // (e.g., `index.mjs` swapped) is caught.
  const trustedFromInstall = isInstalledPack(packDir);
  if (trustedFromInstall) {
    const reason = verifyInstalledPack(packDir);
    if (reason) {
      log.error('installed pack tampering detected; refusing to load', { packDir, reason });
      return null;
    }
  }

  // Per spec/v1/node-packs.md: SRI + Ed25519 verification is REQUIRED for
  // packs from a registry. The sample only loads from disk so verification
  // is opt-in via the manifest's `signature` block — this exists primarily
  // to demonstrate the verification path; production callers wire this for
  // every pack tarball before extraction.
  if (manifest.signature && !trustedFromInstall) {
    const pubPath = join(packDir, manifest.signature.publicKeyPath);
    const sigPath = join(packDir, manifest.signature.signaturePath);
    if (!existsSync(pubPath) || !existsSync(sigPath)) {
      log.warn('pack signature declared but key/sig file missing', { packDir, pubPath, sigPath });
      return null;
    }
    const result = verifyPackSignature({
      tarballBytes: manifestRaw,
      expectedIntegrity: manifest.signature.integrity,
      signatureBase64: readFileSync(sigPath, 'utf-8').trim(),
      publicKeyPem: readFileSync(pubPath, 'utf-8'),
    });
    if (!result.ok) {
      log.error('pack signature verification failed; refusing to load', { packDir, reason: result.reason });
      return null;
    }
    log.info('pack signature verified', { packDir });
  }

  // ── ADR 0555 P0: trust gate ─────────────────────────────────────────────
  //
  // This runs BEFORE the dynamic import below, and that ordering is the whole
  // control. `await import(url)` EXECUTES the module's top level — a pack that
  // is malicious has already run by the time any `execute()` wrapper could
  // refuse it. "Load it but don't dispatch it" is not a boundary for ES
  // modules; refusing the import is.
  //
  // Refusing to import does NOT hide the pack: `host/nodeCatalogBuilder.ts`
  // builds the palette by scanning `pack.json` from disk, independent of the
  // node registry. So the ADR's "installable but not dispatchable" holds — the
  // pack stays visible, its nodes stay listed, and only execution is denied.
  //
  // We register a REFUSAL STUB for each manifest-declared typeId rather than
  // registering nothing. Registering nothing makes the executor report an
  // unknown node type, which sends whoever debugs it looking for a missing
  // pack instead of a rejected one — a misleading error is its own defect.
  const trust = classifyPackDir(packDir);
  if (!trust.dispatchable) {
    log.error('pack is not dispatchable — refusing to import its code (ADR 0555 P0)', {
      packDir,
      pack: trust.packName,
      version: trust.version,
      tier: trust.tier,
      reason: trust.reason,
      ...(trust.detail ? { detail: trust.detail } : {}),
    });
    return registerRefusalStubs(manifest, trust);
  }

  const entry = manifest.runtime?.entry ?? './index.mjs';
  const entryPath = join(packDir, entry);
  const moduleUrl = pathToFileURL(entryPath).toString();

  // Dynamic import. Best-effort — no sandbox. Real hosts run packs
  // in a worker_threads sandbox or wasm runtime per RFC 0008.
  const importClaim = claimNodePackImport(packDir, manifestRaw);
  const loaded = (await import(moduleUrl)) as { nodes?: Record<string, unknown> };
  assertNodePackImportUnchanged(importClaim);
  if (!loaded.nodes || typeof loaded.nodes !== 'object') {
    log.warn('pack export missing `nodes` map', { packDir });
    return null;
  }

  const first: NodeModule | null = null;
  let firstReturned: NodeModule | null = first;
  const registry = getNodeRegistry();
  const servedByRuntimeFloor: string[] = [];
  const hostOwnedSkipped: string[] = [];
  for (const [typeId, fn] of Object.entries(loaded.nodes)) {
    if (typeof fn !== 'function') continue;
    // ADR 1151 — explicit side-effect roles bind this dispatchable module even
    // when the build held its bare typeId live. Unknown nodes retain ADR1048's
    // fail-closed floor. No candidate publishes a census row before acceptance.
    const floor = classifyUnbuiltPackNode(typeId, manifest.nodes?.find((n) => n.typeId === typeId));
    const nodeVersion = manifest.nodes?.find((n) => n.typeId === typeId)?.version;
    const module: NodeModule = {
      typeId,
      version: manifest.version,
      ...(typeof nodeVersion === 'string' ? { nodeVersion } : {}),
      ...(floor?.served ? { sideEffecting: true } : {}),
      // ADR 0555 P1 — provenance + isolation eligibility travel WITH the
      // registered module. The executor cannot re-derive either at dispatch
      // time (it holds a typeId and a function, not a pack dir), and a second
      // lookup keyed on typeId would be a second source of truth about which
      // pack a node came from.
      packOrigin: {
        packName: manifest.name,
        packVersion: manifest.version,
        packDir,
        entryUrl: moduleUrl,
        typeId,
        tier: trust.tier,
        isolation: packNodeEligibility(manifest, typeId),
      },
      ...(() => {
        // ADR 0936 — the manifest entry's declared data fields travel with the module.
        const dataFields = readNodeDataFields(manifest.nodes?.find((n) => n.typeId === typeId));
        return dataFields ? { dataFields } : {};
      })(),
      ...(() => {
        const keepUnsetConfig = readKeepUnsetConfig(manifest.nodes?.find((n) => n.typeId === typeId));
        return keepUnsetConfig ? { keepUnsetConfig } : {};
      })(),
      async execute(ctx) {
        // Forward the spec-defined NodeContext surface to the pack.
        // Packs receive `inputs` + `config` (the static node config)
        // PLUS the host-capability methods (`callAI`, `callAIWithTools`,
        // `emit`, `secrets`, …) per `spec/v1/host-capabilities.md`.
        // The pack-side `pack-node-error` shape preserves whatever the
        // node throws; we don't downgrade errors with `code` to a
        // generic `pack_node_error` because policy-denied / model-not-
        // allowed errors need their canonical code to propagate to
        // the run event log.
        let result: unknown;
        try {
          result = await (fn as (c: unknown) => Promise<unknown>)(ctx);
        } catch (err) {
          // ctx.suspend/ctx.interrupt threw — let the executor convert it to a
          // suspended outcome (don't downgrade it to pack_node_error here).
          if (err instanceof SuspendSignal) throw err;
          // ADR 0585 / 0162 correction: only the original host control object
          // for this already-lost run can leave the pack error boundary. A pack
          // name/field imitation, another run or an unmarked error is a failure.
          if (err instanceof LeaseLostError && err.runId === ctx.runId
              && hasLostDispatchLease(ctx.runId)) throw err;
          const code =
            err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
              ? ((err as { code: string }).code)
              : 'pack_node_error';
          const rawMessage = err instanceof Error ? err.message : String(err);
          // {host_capability_missing, HOST_CAPABILITY_MISSING} is the
          // common case for packs that delegate to ctx.storage / ctx.db
          // / ctx.fs / etc. on hosts that don't advertise the surface.
          // Augment with a guide pointer instead of leaving the bare
          // delegate error. (The casing varies across packs — some use
          // SCREAMING_SNAKE, others lower_snake. Match both.)
          const message =
            code.toLowerCase() === 'host_capability_missing'
              ? `${rawMessage}. This host does not advertise the required surface — see GET /.well-known/openwop capabilities.hostSurfaces, or run examples/hosts/postgres for a host that wires every surface.`
              : rawMessage;
          return { status: 'failure', error: { code, message } };
        }
        const r = result as { status?: string; outputs?: unknown; error?: { code?: unknown; message?: unknown } };
        if (r.status === 'success') {
          return { status: 'success', outputs: r.outputs };
        }
        // CHAINX-5: a node that signals failure by RETURNING `{status:'failed',
        // error}` (vs throwing) keeps its OWN error.code/message — same as the
        // throw path above. Previously this discarded it into a generic
        // `pack_node_error`, hiding canonical codes (not_eligible /
        // already_enrolled / connector_no_connection) from the run event log.
        const returnedCode = typeof r.error?.code === 'string' ? r.error.code : 'pack_node_error';
        const returnedMessage =
          typeof r.error?.message === 'string' ? r.error.message : 'Pack node returned non-success outcome';
        return { status: 'failure', error: { code: returnedCode, message: returnedMessage } };
      },
    };
    if (!registry.registerFromPack(module)) {
      hostOwnedSkipped.push(module.typeId);
      continue;
    }
    if (floor) {
      recordRuntimeFloorDecision(module, manifest.name, floor);
      if (floor.served) servedByRuntimeFloor.push(typeId);
    }
    if (!firstReturned) firstReturned = module;
  }
  logHostOwnedSkipped(manifest, hostOwnedSkipped);
  if (servedByRuntimeFloor.length > 0) {
    log.warn('accepted pack modules are SERVED on replay by their runtime manifest floor (ADR 1151)', {
      pack: manifest.name,
      version: manifest.version,
      tier: trust.tier,
      typeIds: servedByRuntimeFloor,
    });
  }
  return firstReturned;
}

/**
 * Register a non-executing stub for every typeId a non-dispatchable pack
 * declares, so a workflow referencing one fails with the REAL reason.
 *
 * Codes are distinct per tier because they mean different things to an
 * operator: `pack_revoked` is a security action they (or their steward) took;
 * `pack_untrusted` is missing attestation they can fix by installing the pack
 * properly or regenerating the steward manifest.
 */
function registerRefusalStubs(
  manifest: PackManifest,
  trust: PackTrustVerdict,
): NodeModule | null {
  const code = trust.tier === 'revoked' ? 'pack_revoked' : 'pack_untrusted';
  const message =
    trust.tier === 'revoked'
      ? `Pack '${trust.packName}'${trust.version ? `@${trust.version}` : ''} is REVOKED and will not execute (ADR 0555).`
      : `Pack '${trust.packName}'${trust.version ? `@${trust.version}` : ''} is untrusted (${trust.reason})`
        + ` and will not execute. It is not steward-attested in packs/.steward-manifest.json,`
        + ` not adopter-attested in packs/.adopter-manifest.json (ADR 1048), and not verified by an install marker.`;

  const registry = getNodeRegistry();
  let firstReturned: NodeModule | null = null;
  const hostOwnedSkipped: string[] = [];
  for (const declared of manifest.nodes ?? []) {
    if (!declared || typeof declared.typeId !== 'string') continue;
    const stub: NodeModule = {
      typeId: declared.typeId,
      // Already the node's own version, so a pin is compared with the right one.
      version: declared.version ?? manifest.version,
      executionRefusal: { code, message },
      // eslint-disable-next-line @typescript-eslint/require-await
      async execute() {
        return { status: 'failure', error: { code, message } };
      },
    };
    if (!registry.registerFromPack(stub)) {
      hostOwnedSkipped.push(stub.typeId);
      continue;
    }
    if (!firstReturned) firstReturned = stub;
  }
  logHostOwnedSkipped(manifest, hostOwnedSkipped);
  return firstReturned;
}

/** #5808 — a pack declaring a typeId the host registered itself loads the rest
 *  of its nodes; the host's node keeps the id. Logged, not thrown, so one
 *  overlapping alias never takes a whole pack down. */
function logHostOwnedSkipped(manifest: PackManifest, typeIds: string[]): void {
  if (typeIds.length === 0) return;
  log.warn('pack nodes NOT registered: the host owns these typeIds', {
    pack: manifest.name,
    version: manifest.version,
    typeIds,
  });
}

/**
 * Verify a pack tarball's SRI integrity hash + Ed25519 signature.
 *
 * This helper covers the LEGACY on-disk shape (sha384 integrity over
 * the raw `pack.json` bytes; signature over those same bytes). It's
 * NOT the registry recipe — packs from packs.openwop.dev are SHA-256
 * SRI over the whole tarball, with Ed25519 signing the raw
 * `pack.json` bytes extracted from the tarball. See
 * `registry/scripts/verify-signatures.mjs` (canonical) and
 * `packs/registryInstaller.ts` (this codebase's consumer) for that
 * flow.
 *
 * SRI verifies bytes-vs-hash; signature verifies bytes-vs-key. The
 * signature is NOT over the SRI hash — that would be a layer of
 * indirection the canonical verifier doesn't perform.
 */
export interface VerifyResult {
  ok: boolean;
  reason?: string;
}

export function verifyPackSignature(input: {
  tarballBytes: Buffer;
  expectedIntegrity: string;
  signatureBase64: string;
  publicKeyPem: string;
}): VerifyResult {
  // SRI: prefix is the algorithm name; we only support sha384 here.
  const [algo, expectedB64] = input.expectedIntegrity.split('-');
  if (algo !== 'sha384') {
    return { ok: false, reason: `unsupported integrity algorithm: ${algo}` };
  }
  const computed = createHash('sha384').update(input.tarballBytes).digest('base64');
  if (computed !== expectedB64) {
    return { ok: false, reason: 'sri_mismatch' };
  }

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(input.publicKeyPem);
  } catch (err) {
    return { ok: false, reason: `invalid_public_key: ${err instanceof Error ? err.message : 'unknown'}` };
  }

  // Ed25519 signs the manifest bytes directly (NOT the SRI hash).
  // Mirrors `registry/scripts/verify-signatures.mjs` so a publisher
  // who reads either helper builds compatible signatures.
  const sig = Buffer.from(input.signatureBase64, 'base64');
  const verified = verifySig(null, input.tarballBytes, publicKey, sig);
  if (!verified) {
    return { ok: false, reason: 'signature_invalid' };
  }
  return { ok: true };
}
