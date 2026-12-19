/**
 * Issue 6236 — robots.txt advertises `llms.txt` only when that door answers.
 *
 * MEASURED on casavoga.com (backend 6021b94a4d): robots.txt carried
 * `# llms.txt: <origin>/llms.txt` while `/llms.txt` answered 404 "No
 * documentation site here." (the site org had no docs and no preamble). The
 * property pinned here is parity: robots names the door ⇔ the door answers 200,
 * on the root origin and on the per-org public robots. Publishing reads the
 * answer through `host/llmsTxtAnswers` (the docs feature registers it), so
 * publishing stays docs-ignorant (ADR 0392).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { ensureSystemSite, SYSTEM_SITE_ORG } from '../src/host/systemSite.js';
import { ensureSystemSiteDocs } from '../src/host/systemSiteDocs.js';
import { rootRobotsTxt, __resetPublicReadCaches } from '../src/features/publishing/publishingService.js';
import { llmsTxtWouldAnswer } from '../src/features/docs/docsService.js';
import { llmsTxtAnswers, registerLlmsTxtAnswers, __unregisterLlmsTxtAnswers } from '../src/host/llmsTxtAnswers.js';
import { systemSiteLlmsPreamble } from '../src/host/systemSiteProfile.js';

/** Put back exactly what the docs feature registers at boot (feature.ts). */
const restoreBootRegistration = (): void => registerLlmsTxtAnswers((orgId) => llmsTxtWouldAnswer(orgId, systemSiteLlmsPreamble(orgId)));

let PORT = 0; let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; res(); }); });
  const docs = getToggleDefault('docs');
  if (docs) await saveConfig({ ...docs, status: 'on' }, 'test');
  await ensureSystemSite();
  await ensureSystemSiteDocs();
  __resetPublicReadCaches();
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(() => { delete process.env.OPENWOP_PUBLIC_SITE_ORG_ID; });

function get(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path, headers: { 'user-agent': 'GPTBot/1.1' } }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw }));
    });
    req.on('error', reject);
    req.end();
  });
}

const LLMS_LINE = /^# llms\.txt: /m;

describe('issue 6236 — the root robots.txt names /llms.txt only when it answers', () => {
  it('a site org whose llms.txt answers: robots names it, and the door is 200', async () => {
    process.env.OPENWOP_PUBLIC_SITE_ORG_ID = SYSTEM_SITE_ORG;
    const robots = await get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.body).toMatch(LLMS_LINE);
    expect((await get('/llms.txt')).status).toBe(200);
  });

  it('a site org with no docs and no preamble: the door 404s, and robots does not name it', async () => {
    process.env.OPENWOP_PUBLIC_SITE_ORG_ID = 'org-with-no-docs-6236';
    expect((await get('/llms.txt')).status).toBe(404);
    const robots = await get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.body).not.toMatch(LLMS_LINE);
    expect(robots.body).toContain('Sitemap:'); // the rest of robots is unchanged
  });

  it('no site org: neither a Sitemap nor an llms.txt line', async () => {
    const robots = await get('/robots.txt');
    expect(robots.body).not.toMatch(LLMS_LINE);
    expect(robots.body).not.toContain('Sitemap:');
  });

  it('rootRobotsTxt writes the line only when told the door answers', () => {
    expect(rootRobotsTxt('https://x.example', true, true)).toContain('# llms.txt: https://x.example/llms.txt\n');
    expect(rootRobotsTxt('https://x.example', true, false)).not.toMatch(LLMS_LINE);
  });
});

describe('issue 6236 — the per-org public robots.txt reads the same answer', () => {
  const path = `/host/openwop-app/public/${encodeURIComponent(SYSTEM_SITE_ORG)}/robots.txt`;
  it('names the org llms.txt only when the registered answer says the door opens', async () => {
    // No site org set, so this is the per-org branch, not the root one.
    try {
      registerLlmsTxtAnswers(async () => false);
      const closed = await get(path);
      expect(closed.status).toBe(200);
      expect(closed.body).toContain('Sitemap:');
      expect(closed.body).not.toMatch(LLMS_LINE);
      registerLlmsTxtAnswers(async () => true);
      expect((await get(path)).body).toMatch(new RegExp(`^# llms\\.txt: .*/public/${SYSTEM_SITE_ORG}/llms\\.txt$`, 'm'));
    } finally {
      restoreBootRegistration();
    }
  });
});

describe('issue 6236 — the docs-registered answer uses the llmsTxt door rule', () => {
  it('published docs or a preamble answer; neither does not', async () => {
    expect(await llmsTxtWouldAnswer(SYSTEM_SITE_ORG, null)).toBe(true);
    expect(await llmsTxtWouldAnswer('org-with-no-docs-6236', null)).toBe(false);
    expect(await llmsTxtWouldAnswer('org-with-no-docs-6236', { title: 't', summary: 's', body: 'b' })).toBe(true);
  });

  it('the docs feature registered it at boot, and it agrees with the door', async () => {
    expect(await llmsTxtAnswers(SYSTEM_SITE_ORG)).toBe(true);
    expect(await llmsTxtAnswers('org-with-no-docs-6236')).toBe(false);
  });

  it('nothing registered or a throwing lookup reads as "no" (never advertise a door that may 404)', async () => {
    __unregisterLlmsTxtAnswers();
    try {
      expect(await llmsTxtAnswers(SYSTEM_SITE_ORG)).toBe(false);
      registerLlmsTxtAnswers(async () => { throw new Error('boom'); });
      expect(await llmsTxtAnswers(SYSTEM_SITE_ORG)).toBe(false);
    } finally {
      restoreBootRegistration();
    }
  });
});
