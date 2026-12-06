/**
 * ADR 1172 — new installs keep finished runs for 180 days by default; existing
 * installs keep them forever, as before.
 *
 * Red when: an install that predates the change (or cannot prove its age)
 * starts deleting runs without the operator asking (2); a new install does not
 * get the default (2); the operator's explicit value, including `0`, stops
 * winning, or a typo starts deleting (1); a finished run on a new install is not
 * stamped for removal (3); Data Health hides where the value came from (4); an
 * in-memory store gets the default (2).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { FIRST_INSTALL_VERSION_KEY } from '../src/host/appVersion.js';
import { applyInstallRunRetentionDefault, applyInstallChainPackSignatureDefault } from '../src/host/runRetentionDefault.js';
import { chainPackSignaturesRequired, setChainPackSignatureDefault } from '../src/host/workflowChainPackLoader.js';
import {
  defaultRetentionDays, runRetentionSource, setInstallRunRetentionDefault, withRemovalStamp,
  NEW_INSTALL_RUN_RETENTION_DAYS, __resetInstallRunRetentionDefault,
} from '../src/storage/runRetentionStamp.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';

const ENV = 'OPENWOP_RUN_RETENTION_DAYS';
const saved = process.env[ENV];
afterEach(() => {
  if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved;
  __resetInstallRunRetentionDefault();
  setChainPackSignatureDefault(false);
});

describe('ADR 1172 — the effective run retention', () => {
  it('1. the operator\'s value wins, 0 turns it off, and a typo keeps data', () => {
    delete process.env[ENV];
    expect(defaultRetentionDays()).toBe(0);
    expect(runRetentionSource()).toBe('off');
    setInstallRunRetentionDefault(180);
    expect(defaultRetentionDays()).toBe(180);
    expect(runRetentionSource()).toBe('new-install-default');
    process.env[ENV] = '30';
    expect(defaultRetentionDays()).toBe(30);
    expect(runRetentionSource()).toBe('env');
    process.env[ENV] = '0';
    expect(defaultRetentionDays()).toBe(0); // explicit opt-out beats the default
    process.env[ENV] = 'ninety';
    expect(defaultRetentionDays()).toBe(0);
  });

  it('2. only an install created on the changing release or later gets the default', async () => {
    delete process.env[ENV];
    const cases: Array<[string | null, number]> = [
      ['0.24.0', NEW_INSTALL_RUN_RETENTION_DAYS],
      ['0.25.3', NEW_INSTALL_RUN_RETENTION_DAYS],
      ['0.23.9', 0],
      ['pre:0.26.0', 0], // existed before provenance was stamped: always older
      [null, 0],         // cannot prove its age
    ];
    for (const [stamp, want] of cases) {
      const storage = await openStorage('memory://');
      if (stamp !== null) await storage.setAppMeta(FIRST_INSTALL_VERSION_KEY, stamp);
      expect(await applyInstallRunRetentionDefault(storage, { durable: true }), String(stamp)).toBe(want);
      expect(defaultRetentionDays(), String(stamp)).toBe(want);
    }
    // An in-memory store (evaluation, tests) never gets it: nothing survives a restart to bound.
    const mem = await openStorage('memory://');
    await mem.setAppMeta(FIRST_INSTALL_VERSION_KEY, '0.24.0');
    expect(await applyInstallRunRetentionDefault(mem, { durable: false })).toBe(0);
  });

  it('3. a finished run on a new install is stamped for removal; an old install\'s is not', () => {
    delete process.env[ENV];
    const completedAt = '2026-11-27T00:00:00.000Z';
    expect(withRemovalStamp({ status: 'completed', completedAt }).removalAt).toBeUndefined();
    setInstallRunRetentionDefault(180);
    expect(withRemovalStamp({ status: 'completed', completedAt }).removalAt).toBe('2027-05-26T00:00:00.000Z');
    expect(withRemovalStamp({ status: 'running' }).removalAt).toBeUndefined();
  });

  it('4. Data Health says when the value is the new-install default', async () => {
    delete process.env[ENV];
    setInstallRunRetentionDefault(180);
    const storage = await openStorage('memory://');
    const live = await buildDataHealthReport({ storage, env: process.env });
    expect(live.checks.find((c) => c.id === 'run-retention')).toMatchObject({ status: 'ok', code: 'bounded-default', params: { days: 180 } });
    const explicit = await buildDataHealthReport({ storage, env: { [ENV]: '45' } });
    expect(explicit.checks.find((c) => c.id === 'run-retention')).toMatchObject({ code: 'bounded', params: { days: 45 } });
    const off = await buildDataHealthReport({ storage, env: { [ENV]: '0' } });
    expect(off.checks.find((c) => c.id === 'run-retention')).toMatchObject({ code: 'forever' });
  });

  it('5. chain-pack signatures: enforced by default only on a new strict-profile durable install; the env var wins', async () => {
    const fresh = async (stamp: string | null) => {
      const st = await openStorage('memory://');
      if (stamp !== null) await st.setAppMeta(FIRST_INSTALL_VERSION_KEY, stamp);
      return st;
    };
    expect(await applyInstallChainPackSignatureDefault(await fresh('0.24.0'), { durable: true, profile: 'strict' })).toBe(true);
    expect(chainPackSignaturesRequired({})).toBe(true);
    expect(chainPackSignaturesRequired({ OPENWOP_REQUIRE_CHAINPACK_SIGNATURES: 'false' })).toBe(false); // opt-out
    expect(await applyInstallChainPackSignatureDefault(await fresh('0.24.0'), { durable: true, profile: 'evaluation' })).toBe(false);
    expect(await applyInstallChainPackSignatureDefault(await fresh('0.23.0'), { durable: true, profile: 'strict' })).toBe(false); // existing install
    expect(await applyInstallChainPackSignatureDefault(await fresh('0.24.0'), { durable: false, profile: 'strict' })).toBe(false);
    expect(chainPackSignaturesRequired({})).toBe(false);
    expect(chainPackSignaturesRequired({ OPENWOP_REQUIRE_CHAINPACK_SIGNATURES: 'true' })).toBe(true); // opt-in
  });
});
