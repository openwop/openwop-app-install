/**
 * ADR 0411 (implementation note 2026-12-19) — the v2 `aiProviders.videoGeneration`
 * facet is advertised ONLY while a video provider is configured.
 *
 * The facet is declared in the Accepted RFC 0169 (`spec/v2/facets/aiProviders.schema.json`,
 * boolean; `schemas/v2/declaration.json` lists it under `aiProviders.facets`), so
 * claiming it is host work, not a wire change. Claiming it WITHOUT a configured
 * provider is a dishonest wire claim (CLAUDE.md, RFC section).
 *
 * Video is BYOK-only on this host: `callVideoGenerator` always exists, and
 * dispatches `replicate` given a per-call BYOK ref. That path existing is not a
 * configuration, and neither is the test-seam mock, so the BYOK-only and
 * mock-only cases must stay silent until the operator opts in.
 *
 * Red when: the facet appears without `OPENWOP_VIDEO_PROVIDER_ENABLED=true`
 * (default, BYOK-only, mock-seam, or a truthy non-'true' value); it is missing
 * or not `true` when configured; `replicate` (the provider a video call names)
 * is not in `providers` while the facet is claimed, or leaks into `providers`
 * while it is not; or the configured document fails the vendored v2 schema.
 *
 * unique-kill: backend/typescript/src/routes/discovery.ts — making the v2 `aiProviders.videoGeneration` facet unconditional (dropping the `videoGenerationAdvertised()` gate) claims video with no provider configured; this file turns red and no other test reads the facet.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildV2Advertisement } from '../src/routes/discovery.js';
import { videoGenerationAdvertised } from '../src/aiProviders/aiProvidersHost.js';
import type { AppConfig } from '../src/index.js';

const CONFIG: AppConfig = { port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false };
const KEYS = ['OPENWOP_VIDEO_PROVIDER_ENABLED', 'OPENWOP_TEST_SEAM_ENABLED'] as const;
const prior = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (prior[k] === undefined) delete process.env[k];
    else process.env[k] = prior[k];
  }
});

function aiProviders(): { videoGeneration?: unknown; providers: string[] } {
  const doc = buildV2Advertisement(CONFIG) as { aiProviders: { videoGeneration?: unknown; providers: string[] } };
  return doc.aiProviders;
}

describe('ADR 0411 — v2 videoGeneration is claimed only when a provider is configured', () => {
  it('unconfigured: the facet is absent and replicate is not a listed provider', () => {
    delete process.env.OPENWOP_VIDEO_PROVIDER_ENABLED;
    expect(videoGenerationAdvertised()).toBe(false);
    const ap = aiProviders();
    expect('videoGeneration' in ap).toBe(false);
    expect(ap.providers).not.toContain('replicate');
  });

  it('BYOK-only / mock-seam host without the opt-in: still no claim', () => {
    delete process.env.OPENWOP_VIDEO_PROVIDER_ENABLED;
    process.env.OPENWOP_TEST_SEAM_ENABLED = 'true'; // the mock video provider is reachable
    const ap = aiProviders();
    expect('videoGeneration' in ap).toBe(false);
    expect(ap.providers).not.toContain('replicate');
  });

  it('a truthy value other than exactly "true" is not a configuration', () => {
    for (const v of ['1', 'TRUE', 'yes', '']) {
      process.env.OPENWOP_VIDEO_PROVIDER_ENABLED = v;
      expect(videoGenerationAdvertised(), v).toBe(false);
      expect('videoGeneration' in aiProviders(), v).toBe(false);
    }
  });

  it('configured: videoGeneration is true and replicate is listed exactly once', () => {
    process.env.OPENWOP_VIDEO_PROVIDER_ENABLED = 'true';
    expect(videoGenerationAdvertised()).toBe(true);
    const ap = aiProviders();
    expect(ap.videoGeneration).toBe(true);
    expect(ap.providers.filter((p) => p === 'replicate')).toEqual(['replicate']);
  });

  it('configured: the document still satisfies the vendored v2 capabilities schema', () => {
    process.env.OPENWOP_VIDEO_PROVIDER_ENABLED = 'true';
    const V2 = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'schemas', 'v2');
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const f of readdirSync(V2)) {
      if (!f.endsWith('.json')) continue;
      try { ajv.addSchema(JSON.parse(readFileSync(join(V2, f), 'utf8')) as Record<string, unknown>, f); } catch { /* sibling's own test */ }
    }
    const root = JSON.parse(readFileSync(join(V2, 'capabilities.schema.json'), 'utf8')) as { $id?: string };
    const validate = (root.$id ? ajv.getSchema(root.$id) : undefined) ?? ajv.getSchema('capabilities.schema.json');
    if (!validate) throw new Error('capabilities.schema.json did not register — the check would be vacuous');
    const doc = buildV2Advertisement(CONFIG);
    const ok = validate(doc);
    const errors = (validate.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message}`);
    expect(errors, errors.join('\n')).toEqual([]);
    expect(ok).toBe(true);
    expect((doc as { aiProviders: { videoGeneration?: unknown } }).aiProviders.videoGeneration).toBe(true);
  });
});
