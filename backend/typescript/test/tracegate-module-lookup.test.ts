/**
 * ADR 0968 P2 — the boot digest's module lookup still works on the INSTALLED vitest
 * and vite. A bump used to switch it off silently: every registry part of the digest
 * became an error, and no test or log line said so (vitest 4.1.12, 2026-10-24).
 */
// proofline-kit: this checks vitest's module runner, which the manifest (booted under tsx) cannot see.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../src/index.js';
import * as toggles from '../src/host/featureToggles/registry.js';
import { evaluatedModule, INSTALLED_TOOLCHAIN, VERIFIED_TOOLCHAIN } from './setup/evaluatedModule.js';
import { bootDigest } from './support/tracegateBootDigest.js';

let app: Express;
beforeAll(async () => {
  app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
});

describe('Tracegate boot digest: vitest module lookup (ADR 0968 P2)', () => {
  it('the installed vitest and vite are the verified ones (on a bump, follow "TO BUMP" in test/setup/evaluatedModule.ts)', () => {
    expect(INSTALLED_TOOLCHAIN).toEqual(VERIFIED_TOOLCHAIN);
  });

  it('returns the SAME evaluated module instance this file imports, not a copy', () => {
    const found = evaluatedModule('host/featureToggles/registry') as typeof toggles;
    expect(found.listToggleDefaults).toBe(toggles.listToggleDefaults);
    expect(found.listToggleDefaults().length).toBeGreaterThan(0); // the boot filled it
  });

  it('throws for a module that was not evaluated, and for an unverified toolchain', () => {
    expect(() => evaluatedModule('host/no-such-module')).toThrow('not loaded: host/no-such-module');
    expect(() => evaluatedModule('host/featureToggles/registry', { ...VERIFIED_TOOLCHAIN, vitest: '0.0.0' })).toThrow('vitest 0.0.0: module lookup verified only on');
    expect(() => evaluatedModule('host/featureToggles/registry', { ...VERIFIED_TOOLCHAIN, vite: '0.0.0' })).toThrow('vite 0.0.0: module lookup verified only on');
  });

  it('every part of a real boot digest is read: none is an error', () => {
    const digest = bootDigest(app, evaluatedModule);
    const parts = JSON.parse(digest.slice(digest.indexOf('{'))) as Record<string, string>;
    expect(Object.keys(parts).length).toBeGreaterThan(20);
    expect(Object.entries(parts).filter(([, v]) => v.startsWith('error:'))).toEqual([]);
  });
});
