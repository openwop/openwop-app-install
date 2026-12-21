/**
 * Core-shrink S6 (ADR 1241 Wave 0) — the default distribution's served
 * `/.well-known/openwop` is byte-identical before and after the
 * `discoveryFacets` seam.
 *
 * The two snapshots were written on `origin/main` BEFORE the seam existed and
 * are unchanged by it: one with the four seam-gated env flags off (the default),
 * one with all four on (`agents.deployment`, `agents.proposals`, `agents.goals`,
 * `dataResidency`), so both the dark and the lit arms are pinned. Two machine-
 * specific values are normalised: the ephemeral listen origin (random port)
 * and the checkout's absolute path (the `host.fs` note names its sandbox dir),
 * which becomes `<repo>` so the snapshot passes in any worktree or machine.
 *
 * One more machine-specific value: `contentEncodings` lists `zstd` only when the
 * running Node has `zlib.zstdCompressSync` (≥ 22.15/23), so the served advert is
 * inherently runtime-dependent. It is normalised the same way as the origin and
 * the checkout path — the snapshot pins the advert's SHAPE, not this host's
 * Node version.
 *
 * Red when: a facet appears, disappears or changes shape in the default build;
 * or the document's key order or bytes change for any reason (re-cut the
 * snapshot only for an intended advertisement change, and say why in the PR).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/index.js';
import { IS_FORK, expectAdvertCovers } from './helpers/forkAware.js';

const FLAGS: Record<string, string> = {
  OPENWOP_AGENT_DEPLOYMENT: 'on',
  OPENWOP_PROPOSALS_ENABLED: 'true',
  OPENWOP_GOALS_ENABLED: 'true',
  OPENWOP_DATA_RESIDENCY_ENABLED: 'true',
  OPENWOP_DATA_RESIDENCY_REGIONS: 'eu,us',
};
const saved: Record<string, string | undefined> = {};
// This file lives at <repo>/backend/typescript/test/.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

let server: http.Server;
let BASE = '';

beforeAll(async () => {
  for (const k of Object.keys(FLAGS)) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 't', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise<void>((r) => server.close(() => r()));
});

async function served(): Promise<string> {
  const res = await fetch(`${BASE}/.well-known/openwop`);
  expect(res.status).toBe(200);
  const body = await res.text();
  // Pretty-print for a reviewable diff; key order is preserved by JSON.parse.
  const normalised = body.split(BASE).join('<origin>').split(REPO_ROOT).join('<repo>');
  const parsed = JSON.parse(normalised);
  // `zstd` is the only encoding gated on the runtime's Node version (restTransport).
  // The advert is nested (under the host extensions), so find it wherever it sits.
  const strip = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'openwop-app.rest-transport' && v && typeof v === 'object') {
        const t = v as { contentEncodings?: unknown };
        if (Array.isArray(t.contentEncodings)) t.contentEncodings = t.contentEncodings.filter((e: unknown) => e !== 'zstd');
      }
      strip(v);
    }
  };
  strip(parsed);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** ADR 1241 G4 fork overlay (2026-12-20): byte-identical on upstream. In a fork that runs
 *  this file, the fork's own registrations (KickTodo's `kicktodo.*` artifact types) are
 *  additions, so the strongest true claim there is upstream's advert ⊆ the fork's. */
async function expectSnapshot(file: string): Promise<void> {
  const body = await served();
  if (!IS_FORK) {
    await expect(body).toMatchFileSnapshot(file);
    return;
  }
  const upstream = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), file), 'utf8')) as unknown;
  expectAdvertCovers(upstream, JSON.parse(body));
}

describe('core-shrink S6 — /.well-known/openwop is byte-identical', () => {
  it('default distribution, seam-gated flags OFF', async () => {
    await expectSnapshot('./__snapshots__/core-shrink-s6-well-known.flags-off.json');
  });

  it('default distribution, all four seam-gated flags ON', async () => {
    for (const [k, v] of Object.entries(FLAGS)) process.env[k] = v;
    try {
      await expectSnapshot('./__snapshots__/core-shrink-s6-well-known.flags-on.json');
    } finally {
      for (const k of Object.keys(FLAGS)) delete process.env[k];
    }
  });
});
