#!/usr/bin/env node
/**
 * Behaviour test for scripts/select-e2e-specs.mjs (touched-route e2e selection) against a
 * throwaway SPA: a shell (main.tsx → App.tsx → chrome/features.tsx) with two lazy routes,
 * a module shared by one route, i18n catalogs loaded through `import.meta.glob`, and three
 * specs (one per route, one whose goto() argument is not a literal).
 *
 * Red when (sabotage-witnessed): import.meta.glob edges are dropped (an i18n catalog reads
 * as "no browser effect" instead of ALL); route closures walk through shell files (the
 * boards page selects the chat spec); a non-literal goto() stops forcing its spec; a
 * backend change stops selecting ALL; unreachable code is let through as "none"; a route
 * module the shell imports eagerly is treated as route-only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'select-e2e-specs.mjs');
const FILES = {
  'frontend/react/src/main.tsx': "import { App } from './App.js';\nimport './i18n/resources.js';\nApp();\n",
  'frontend/react/src/App.tsx': "import { FEATURES } from './chrome/features.js';\nimport { Button } from './ui/Button.js';\nexport const App = () => [FEATURES, Button];\n",
  'frontend/react/src/ui/Button.tsx': 'export const Button = 1;\n',
  'frontend/react/src/i18n/resources.ts': "export const r = import.meta.glob(['/src/features/*/i18n/en.ts']);\n",
  'frontend/react/src/features/boards/i18n/en.ts': 'export default { title: "Boards" };\n',
  'frontend/react/src/chrome/features.tsx': [
    "import { lazy } from 'react';",
    "const BoardsPage = lazy(() => import('../features/boards/BoardsPage.js').then((m) => ({ default: m.BoardsPage })));",
    "const ChatPage = lazy(() => import('../chat/ChatPage.js').then((m) => ({ default: m.ChatPage })));",
    'export const FEATURES = [',
    "  { path: '/boards', element: <BoardsPage />, tier: 'admin' },",
    "  { path: '/boards/:boardId', element: <BoardsPage />, tier: 'admin' },",
    "  { path: '/chat', element: <ChatPage />, tier: 'workspace' },",
    '];',
  ].join('\n'),
  // The boards page imports the FEATURES manifest (as real pages do for nav). A closure that
  // walked through it would reach the chat page too.
  'frontend/react/src/features/boards/BoardsPage.tsx': "import { Card } from './Card.js';\nimport { FEATURES } from '../../chrome/features.js';\nexport const BoardsPage = () => [Card, FEATURES];\n",
  'frontend/react/src/features/boards/Card.tsx': 'export const Card = 1;\n',
  'frontend/react/src/chat/ChatPage.tsx': "import { Button } from '../ui/Button.js';\nexport const ChatPage = () => Button;\n",
  'frontend/react/src/dead/Orphan.tsx': 'export const Orphan = 1;\n',
  'frontend/react/e2e/boards.spec.ts': "test('b', async ({ page }) => { await page.goto(`/boards/${id}`); });\n",
  'frontend/react/e2e/chat.spec.ts': "test('c', async ({ page }) => { await page.goto('/chat'); });\n",
  'frontend/react/e2e/routes.spec.ts': "import { ALL } from './support/routes.js';\nfor (const r of ALL) test(r, async ({ page }) => { await page.goto(r); });\n",
};

function select(files, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'select-e2e-'));
  try {
    for (const [p, body] of Object.entries({ ...FILES, ...overrides })) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), body); }
    const r = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--json', '--files', ...files], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a route-only module selects the specs that visit that route, plus the unresolvable one', () => {
  const r = select(['frontend/react/src/features/boards/Card.tsx']);
  assert.equal(r.mode, 'subset');
  assert.deepEqual(r.specs, ['boards.spec.ts', 'routes.spec.ts']);
  assert.deepEqual(r.routes, ['/boards', '/boards/:boardId']);
});

test('a route closure does not walk through the shell (the boards page imports the manifest)', () => {
  const r = select(['frontend/react/src/chat/ChatPage.tsx']);
  assert.deepEqual([r.mode, r.specs, r.routes], ['subset', ['chat.spec.ts', 'routes.spec.ts'], ['/chat']]);
});

test('a route entry the shell ALSO imports eagerly is shell, so ALL', () => {
  const r = select(['frontend/react/src/chat/ChatPage.tsx'], {
    'frontend/react/src/App.tsx': "import { FEATURES } from './chrome/features.js';\nimport { Button } from './ui/Button.js';\nimport { ChatPage } from './chat/ChatPage.js';\nexport const App = () => [FEATURES, Button, ChatPage];\n",
  });
  assert.equal(r.mode, 'all');
});

test('a shell module selects ALL', () => {
  const r = select(['frontend/react/src/ui/Button.tsx']);
  assert.equal(r.mode, 'all');
  assert.equal(r.specs.length, 3);
});

test('an i18n catalog loaded through import.meta.glob is shell, so ALL', () => {
  const r = select(['frontend/react/src/features/boards/i18n/en.ts']);
  assert.equal(r.mode, 'all');
  assert.match(r.reasons[0], /is in the app shell/);
});

test('backend, packs and config select ALL', () => {
  for (const f of ['backend/typescript/src/server.ts', 'packs/x/pack.json', 'frontend/react/vite.config.ts', 'frontend/react/e2e/support/session.ts']) {
    assert.equal(select([f]).mode, 'all', f);
  }
});

test('a changed spec selects only itself', () => {
  const r = select(['frontend/react/e2e/chat.spec.ts', 'docs/x.md']);
  assert.deepEqual([r.mode, r.specs], ['subset', ['chat.spec.ts']]);
});

test('docs, unit tests and screenshots select nothing', () => {
  const r = select(['docs/adr/0001-x.md', 'frontend/react/src/chat/__tests__/ChatPage.test.tsx', 'frontend/react/e2e/x.spec.ts-snapshots/a-chromium-pinned.png']);
  assert.deepEqual([r.mode, r.specs], ['none', []]);
});

test('a module the import graph cannot reach is unknown, so ALL', () => {
  assert.equal(select(['frontend/react/src/dead/Orphan.tsx']).mode, 'all');
});
