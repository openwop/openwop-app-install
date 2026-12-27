/**
 * ADR 1172 — resolve the install-level run retention default at boot.
 *
 * A NEW install (created on `RUN_RETENTION_DEFAULT_FROM` or later) keeps
 * finished runs for `NEW_INSTALL_RUN_RETENTION_DAYS` unless the operator sets
 * `OPENWOP_RUN_RETENTION_DAYS`. An older install, or one that cannot prove its
 * age (ADR 1164 provenance), keeps them forever, as it always did: an upgrade
 * must never start deleting data by omission.
 *
 * Only for DURABLE storage: an in-memory store (`memory://`, the evaluation
 * profile and the test suite) loses everything on restart, so a default there
 * would change behaviour without bounding anything.
 */
import type { Storage } from '../storage/storage.js';
import { installPredates } from './appVersion.js';
import { NEW_INSTALL_RUN_RETENTION_DAYS, RUN_RETENTION_DEFAULT_FROM, setInstallRunRetentionDefault } from '../storage/runRetentionStamp.js';
import { setChainPackSignatureDefault } from './workflowChainPackLoader.js';
import { deployProfile } from './deployPosture.js';
import { setVectorScanLimitDefault, VECTOR_SCAN_LIMIT_DEFAULT_FROM, type VectorScanLimitMode } from './durable/vectorScanLimit.js';

/** ADR 1225 D4 — `enforce` the full-scan vector limit on an install first booted on
 *  VECTOR_SCAN_LIMIT_DEFAULT_FROM or later; every older install keeps `warn`, so nothing
 *  that works today starts failing on upgrade. `OPENWOP_VECTOR_SCAN_LIMIT` overrides. */
export async function applyInstallVectorScanLimitDefault(storage: Storage): Promise<VectorScanLimitMode> {
  const mode: VectorScanLimitMode = (await installPredates(storage, VECTOR_SCAN_LIMIT_DEFAULT_FROM)) ? 'warn' : 'enforce';
  setVectorScanLimitDefault(mode);
  return mode;
}

/** Resolve and apply the default. Returns the days applied (0 = keep forever). */
export async function applyInstallRunRetentionDefault(storage: Storage, opts: { durable: boolean }): Promise<number> {
  const days = !opts.durable || (await installPredates(storage, RUN_RETENTION_DEFAULT_FROM)) ? 0 : NEW_INSTALL_RUN_RETENTION_DAYS;
  setInstallRunRetentionDefault(days);
  return days;
}

/**
 * ADR 1172 D6 (Data A+ plan MAN-11) — a NEW install on the strict (production)
 * profile refuses unsigned registry chain packs by default. Older installs keep
 * the warn-only posture until the operator sets
 * `OPENWOP_REQUIRE_CHAINPACK_SIGNATURES=true`; `false` opts a new one out.
 * Returns whether enforcement is the default for this install.
 */
/** ADR 1172 D6 — the first release whose new strict-profile installs enforce
 *  chain-pack signatures. Its own constant (review): it happens to equal the
 *  retention one today, but the two policies move independently. */
export const CHAIN_PACK_SIGNATURE_DEFAULT_FROM = '0.24.0';

export async function applyInstallChainPackSignatureDefault(storage: Storage, opts: { durable: boolean; profile?: 'strict' | 'evaluation' }): Promise<boolean> {
  const strict = (opts.profile ?? deployProfile()) === 'strict';
  const required = strict && opts.durable && !(await installPredates(storage, CHAIN_PACK_SIGNATURE_DEFAULT_FROM));
  setChainPackSignatureDefault(required);
  return required;
}
