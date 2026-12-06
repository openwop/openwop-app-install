// node --test scripts/test-deploy-smoke.mjs
// The smoke's verdict rule (pure), its config, and — when the repo's pinned
// Playwright Chromium is installed — the REAL browser probe against loopback
// pages built to fail in each way the smoke exists to catch. Driven by
// scripts/test-deploy-smoke.sh (wired into scripts/ci.sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeRoute, parseConfig, loadPinnedPlaywright, runSmoke } from './lib/deploy-smoke.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const good = { docStatus: 200, mainScript: { url: '/assets/index-a.js', status: 200, contentType: 'text/javascript; charset=utf-8' }, rootFound: true, rootChildren: 2, rootTextLen: 40, pageErrors: [] };

test('a rendered page with a JS bundle and no errors passes', () => {
  assert.deepEqual(judgeRoute(good, { minText: 1 }).ok, true);
});
test('BLANK: an empty root fails', () => {
  const v = judgeRoute({ ...good, rootChildren: 0, rootTextLen: 0 }, { minText: 1 });
  assert.equal(v.ok, false); assert.match(v.reasons.join(), /BLANK/);
});
test('BLANK: elements but no visible text (a stuck spinner) fails', () => {
  assert.equal(judgeRoute({ ...good, rootChildren: 1, rootTextLen: 0 }, { minText: 1 }).ok, false);
});
test('a missing root element fails', () => {
  assert.equal(judgeRoute({ ...good, rootFound: false }, {}).ok, false);
});
test('the bundle served as text/html (the rewrite answered) fails', () => {
  const v = judgeRoute({ ...good, mainScript: { url: 'x', status: 200, contentType: 'text/html' } }, {});
  assert.equal(v.ok, false); assert.match(v.reasons.join(), /not JavaScript/);
});
test('a bundle that 404s fails', () => {
  assert.equal(judgeRoute({ ...good, mainScript: { url: 'x', status: 404, contentType: 'text/javascript' } }, {}).ok, false);
});
test('no main module script at all fails (never "nothing to check")', () => {
  assert.equal(judgeRoute({ ...good, mainScript: null }, {}).ok, false);
});
test('an uncaught page error fails, unless an operator ignore-substring matches', () => {
  const o = { ...good, pageErrors: ['TypeError: x is undefined'] };
  assert.equal(judgeRoute(o, {}).ok, false);
  const v = judgeRoute(o, { ignoreErrors: ['x is undefined'] });
  assert.equal(v.ok, true); assert.equal(v.notes.length, 1);
});
test('a 5xx document fails; a probe error fails; a non-object fails closed', () => {
  assert.equal(judgeRoute({ ...good, docStatus: 502 }, {}).ok, false);
  assert.equal(judgeRoute({ ...good, probeError: 'net::ERR' }, {}).ok, false);
  assert.equal(judgeRoute(null, {}).ok, false);
  assert.equal(judgeRoute({ ...good, docStatus: undefined }, {}).ok, false);
});
test('config: env defaults, flags win, routes must be absolute paths', () => {
  const c = parseConfig([], { BASE: 'https://a.example/', OPENWOP_SMOKE_ROUTES: '/, /dashboard ,/chat' });
  assert.equal(c.base, 'https://a.example'); assert.deepEqual(c.routes, ['/', '/dashboard', '/chat']);
  assert.equal(c.root, '#root'); assert.equal(c.attempts, 2); assert.equal(c.timeoutS, 20);
  assert.deepEqual(parseConfig(['--routes', '/x', '--attempts=5'], { OPENWOP_SMOKE_ROUTES: '/y' }).routes, ['/x']);
  assert.equal(parseConfig(['--attempts=5'], {}).attempts, 5);
  assert.deepEqual(parseConfig([], {}).routes, ['/']);
  assert.throws(() => parseConfig([], { OPENWOP_SMOKE_ROUTES: 'dashboard' }), /must start with/);
  assert.throws(() => parseConfig([], { OPENWOP_SMOKE_TIMEOUT_S: 'soon' }), /non-negative/);
});
test('no BASE → cannot run (2), never a pass', async () => {
  assert.equal(await runSmoke(parseConfig([], { OPENWOP_SMOKE_PROBE_CMD: '/bin/false' }), ROOT, () => {}), 2);
});

// ── real Chromium ───────────────────────────────────────────────────────────
const shell = (bundle) => `<!doctype html><html><head><script type="module" src="/assets/${bundle}"></script></head><body><div id="root"></div></body></html>`;
const BUNDLES = {
  'good.js': ['text/javascript', `document.getElementById('root').innerHTML = '<main><h1>Dashboard</h1></main>';`],
  'blank.js': ['text/javascript', `/* boots, renders nothing — the 2026-11 adopter incident */`],
  'throws.js': ['text/javascript', `document.getElementById('root').innerHTML = '<p>half</p>'; setTimeout(() => { throw new Error('boom after paint'); }, 50);`],
  'late.js': ['text/javascript', `setTimeout(() => { document.getElementById('root').innerHTML = '<p>late but fine</p>'; }, 1500);`],
};
function server() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      const m = p.match(/^\/assets\/(.+)$/);
      if (m) {
        if (m[1] === 'gone.js') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(shell('gone.js')); }
        const b = BUNDLES[m[1]];
        if (!b) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': b[0] }); return res.end(b[1]);
      }
      const name = p.slice(1) || 'good';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(shell(`${name}.js`));
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

const pw = loadPinnedPlaywright(ROOT);
const skip = pw instanceof Error ? `real-browser arms skipped: ${pw.message}` : false;

test('real Chromium: each failure shape is caught, a healthy page passes', { skip, timeout: 120000 }, async () => {
  const s = await server();
  const base = `http://127.0.0.1:${s.address().port}`;
  const run = async (route) => {
    const lines = [];
    const rc = await runSmoke(parseConfig(['--base', base, '--routes', route, '--timeout-s', '4', '--attempts', '1'], {}), ROOT, (l) => lines.push(l));
    return { rc, out: lines.join('\n') };
  };
  try {
    let r = await run('/good'); assert.equal(r.rc, 0, r.out);
    r = await run('/late'); assert.equal(r.rc, 0, `a page that renders within the timeout passes: ${r.out}`);
    r = await run('/blank'); assert.equal(r.rc, 1, r.out); assert.match(r.out, /BLANK/);
    r = await run('/gone'); assert.equal(r.rc, 1, r.out); assert.match(r.out, /not JavaScript/);
    r = await run('/throws'); assert.equal(r.rc, 1, r.out); assert.match(r.out, /boom after paint/);
    r = await run('/good,/blank'); assert.equal(r.rc, 1, `one bad route fails the smoke: ${r.out}`);
  } finally {
    s.close();
  }
});
