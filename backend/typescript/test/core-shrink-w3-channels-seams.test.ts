/**
 * Core-shrink W3 (ADR 1241 P5 Wave 3, SYNTHESIS §5) — builder w3ch: the seams that
 * let `channels` leave core, and the catalog half of the move. Kept apart from
 * `core-shrink-w3-channels.test.ts` (the HTTP lanes) so this file never imports the
 * feature registry or boots the app.
 *
 * Pinned here:
 *  1. SEAM S10 — the agent-label resolver is HOST code: `host/subjectDisplay.ts`
 *     resolves an agent member's label from the registry with nothing registered by
 *     the channels feature (which no longer calls `setAgentLabelResolver`).
 *  2. SEAM — the channel access predicates live in `host/channelAccess.ts`;
 *     `channelService.ts` re-exports the SAME functions, and scheduled-agent-chats
 *     imports the host module, so nothing outside the package imports `channels`.
 *  3. THE CATALOG: `channels` is out of core, in exactly the sellable
 *     `team-collaboration` bundle, off `RETIRED_TOGGLE_IDS`; an include manifest without the bundle drops
 *     the package, one with it keeps it.
 *
 * Sabotage-witnessed: restore the `setAgentLabelResolver` call in the channels feature
 * and drop the host default → case 1 reds; re-import `../channels/channelService.js`
 * from scheduled-agent-chats → case 2 reds; put `channels` back on
 * `RETIRED_TOGGLE_IDS` or in core → case 3 reds.
 *
 * unique-kill: backend/typescript/src/host/channelAccess.ts — the channel access predicates moving back into the channels package, so code outside it imports channels again
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';
import { resolveSubjectDisplays } from '../src/host/subjectDisplay.js';
import * as hostAccess from '../src/host/channelAccess.js';
import * as service from '../src/features/channels/channelService.js';
import { firstPartySources, proofManifest } from './helpers/forkAware.js';

const REPO = join(__dirname, '..', '..', '..');
const BE = join(REPO, 'backend/typescript/src');

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown; group?: string }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

/** U1 importer scan: the shared first-party walk (skips generated *.distribution.ts(x) and a fork's src/adopter). */
const sources = (dir: string): string[] => firstPartySources(dir);

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w3ch-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(proofManifest(manifest)), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('seam S10 — the agent-label resolver is the host default', () => {
  it('an agent member with no add-time label resolves through the registry, with the channels feature never booted', async () => {
    const tenant = `t-w3ch-label-${Date.now()}`;
    getAgentRegistry().register({ agentId: 'w3ch.label-probe', persona: 'Label Probe', label: 'The Label Probe', modelClass: 'general', systemPrompt: 'x', packName: 'test', packVersion: '0', ownerTenant: tenant, toolAllowlist: [] });
    const out = await resolveSubjectDisplays(tenant, ['agent:w3ch.label-probe', 'agent:w3ch.unknown']);
    expect(out.get('agent:w3ch.label-probe')).toEqual({ kind: 'agent', displayName: 'The Label Probe' });
    // Positive control: an unknown agent still falls back to its id tail, never throws.
    expect(out.get('agent:w3ch.unknown')).toMatchObject({ kind: 'agent', fallback: true });
  });

  it('the channels feature no longer registers it', () => {
    const src = readFileSync(join(BE, 'features/channels/feature.ts'), 'utf8').replace(/\/\/.*$/gm, '');
    expect(src).not.toMatch(/setAgentLabelResolver\s*\(/);
  });
});

describe('seam — channel access predicates are host code', () => {
  it('channelService re-exports the very functions host/channelAccess defines', () => {
    for (const name of ['getChannel', 'assertChannelManage', 'isChannelAgentMember', 'canAccessChannel', 'isChannelOwner', 'isChannelManager'] as const) {
      expect(typeof hostAccess[name], name).toBe('function');
      expect(service[name], name).toBe(hostAccess[name]);
    }
  });

  it('no module outside the channels package and the registry imports it', () => {
    const own = join(BE, 'features/channels') + '/';
    const registry = join(BE, 'features/index.ts');
    const pattern = /(?:from\s+|import\s*\(\s*)['"][^'"]*\/features\/channels\/|(?:from\s+|import\s*\(\s*)['"]\.\.\/channels\//;
    const importers: string[] = [];
    let scanned = 0;
    for (const root of [BE, join(REPO, 'frontend/react/src')]) {
      for (const p of sources(root)) {
        scanned += 1;
        if (p.startsWith(own) || p === registry) continue;
        if (pattern.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers, 'a static import pins channels into every build').toEqual([]);
    expect(readFileSync(registry, 'utf8')).toContain("from './channels/feature.js'");
    expect(readFileSync(join(BE, 'features/scheduled-agent-chats/routes.ts'), 'utf8')).toContain("from '../../host/channelAccess.js'");
  });
});

describe('catalog — channels left core for the sellable team-collaboration bundle', () => {
  it('is out of core and in exactly the team-collaboration bundle, which is sellable', () => {
    const f = file();
    expect(f.core).not.toContain('channels');
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes('channels')).map(([b]) => b);
    expect(homes).toEqual(['team-collaboration']);
    expect(f.bundles['team-collaboration']?.sellable, 'sellable (the flag is absent)').toBeUndefined();
    expect(f.bundles['team-collaboration']?.group).toBe('operations');
  });

  it('the bundle id does not reuse a feature id (the `collaboration` feature is realtime co-editing)', () => {
    expect(file().bundles.collaboration, 'a bundle named after a feature it does not contain is refused').toBeUndefined();
  });

  it('the catalog checks clean', () => {
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('is not a retired toggle id any more (ADR 0820 §8.2: a retired id has its overrides wiped at boot)', () => {
    const src = readFileSync(join(BE, 'features/index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\]/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length, 'non-vacuity').toBeGreaterThan(10);
    expect(ids).toContain('kb');
    expect(ids).not.toContain('channels');
  });

  it('an include manifest without team-collaboration drops the package; one with it keeps it', () => {
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.generated).toBe(true);
    expect(without.excludedBackend).toContain('channels');
    expect(without.backendSource).not.toContain("'./channels/feature.js'");
    const withIt = generateInclude({ bundles: ['crm', 'team-collaboration'], features: ['consent'] });
    expect(withIt.excludedBackend).not.toContain('channels');
    expect(withIt.backendSource).toContain("from './channels/feature.js'");
    // scheduled-agent-chats (agents) builds without channels: no closure edge pulls it in.
    const agentsOnly = generateInclude({ bundles: ['agents'], features: ['consent'] });
    expect(agentsOnly.generated).toBe(true);
    expect(agentsOnly.excludedBackend).toContain('channels');
    expect(agentsOnly.excludedBackend).not.toContain('scheduled-agent-chats');
  });
});
