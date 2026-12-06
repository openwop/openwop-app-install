#!/usr/bin/env node
/**
 * Post-deploy SMOKE: does the deployed SPA actually RENDER? (run by deploy.sh
 * after verify-deploy.sh).
 *
 * WHY. verify-deploy.sh proves WHICH commit serves and that `/` references a
 * bundle answering `text/javascript`. Neither proves the app boots. The night
 * unattended deploys were switched on (reported 2026-11-29), an adopter's
 * (kicktodo) frontend went live BLANK at 00:14:04Z and stayed that way until a
 * human rolled it back by hand at 00:15:32Z. With unattended deploys there is no
 * human watching, so the check has to be a browser.
 *
 * Per route, headless Chromium loads BASE+route with a BROWSER user-agent (a bare
 * agent reads the UA-branched bot prerender — the verify-deploy.sh H91 note) and
 * FAILS the route when any of these holds:
 *   - the app root (`--root`, default `#root`) has no element child, or fewer
 *     than `--min-text` visible characters, within `--timeout-s` (BLANK);
 *   - the document's main module script did not answer `200` + a JavaScript
 *     content-type (the rewrite answering `text/html` = the bundle is GONE);
 *   - the page threw an uncaught error (`pageerror`), or the document itself
 *     answered >= 500.
 * A route is retried (`--attempts`, `--retry-wait-s`) so one dropped navigation
 * at 3 a.m. does not roll back a healthy release. A route that never passes fails.
 *
 * Config — flags win, then env (deploy.env carries these for adopters):
 *   --base            BASE                         (required)
 *   --routes          OPENWOP_SMOKE_ROUTES         comma list, default "/"
 *   --root            OPENWOP_SMOKE_ROOT_SELECTOR  default "#root"
 *   --timeout-s       OPENWOP_SMOKE_TIMEOUT_S      default 20
 *   --min-text        OPENWOP_SMOKE_MIN_TEXT       default 1
 *   --attempts        OPENWOP_SMOKE_ATTEMPTS       default 2
 *   --retry-wait-s    OPENWOP_SMOKE_RETRY_WAIT_S   default 10
 *   --ignore-error    OPENWOP_SMOKE_IGNORE_ERRORS  comma list of substrings; a
 *                     page error containing one is reported, not failed
 *
 * The browser is the repo's PINNED Playwright (root node_modules, else
 * frontend/react's e2e pin), resolved the way tools/browser/browse.sh resolves it — and, like it, this never runs a bare
 * `npx playwright install` (that GCs the shared browser cache other checkouts
 * use). browse.sh itself is not reused as the driver: it is a long-lived REPL
 * server whose state file sits at the project root and is shared by every session
 * in the checkout, which is wrong for a one-shot gate.
 *
 * TEST SEAM. OPENWOP_SMOKE_PROBE_CMD names an executable that stands in for the
 * browser: called as `<cmd> <url> <rootSelector> <timeoutMs>`, it prints one
 * observation JSON (the shape `probeRoute` returns). scripts/test-deploy-smoke.sh
 * uses it to drive deploy.sh's rollback path with no browser.
 *
 * Exit: 0 every route passed · 1 a route failed · 2 the smoke could not run
 * (no Playwright / no Chromium / bad config). `--check` exits 0/2 only: "could a
 * smoke run here?", asked BEFORE anything ships.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './entry-module.mjs';

export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/**
 * The pure verdict for one route's observation. Everything the browser saw is
 * passed in, so the rule is testable without one.
 *
 * @param {object} obs  { docStatus, mainScript: {url,status,contentType}|null,
 *                        rootFound, rootChildren, rootTextLen, pageErrors: string[],
 *                        probeError?: string }
 * @param {object} opts { minText, ignoreErrors: string[] }
 * @returns {{ ok: boolean, reasons: string[], notes: string[] }}
 */
export function judgeRoute(obs, opts = {}) {
  const minText = Number.isFinite(opts.minText) ? opts.minText : 1;
  const ignore = Array.isArray(opts.ignoreErrors) ? opts.ignoreErrors.filter(Boolean) : [];
  const reasons = [];
  const notes = [];
  // Fail CLOSED on anything that is not an observation: a probe that returned
  // nothing usable has not shown the page works.
  if (!obs || typeof obs !== 'object') return { ok: false, reasons: ['no observation (the probe returned nothing)'], notes };
  if (obs.probeError) reasons.push(`probe failed: ${obs.probeError}`);
  if (typeof obs.docStatus !== 'number') reasons.push('document status unknown');
  else if (obs.docStatus >= 500) reasons.push(`document answered HTTP ${obs.docStatus}`);
  const ms = obs.mainScript;
  if (!ms || typeof ms !== 'object') {
    reasons.push('no main module script found in the document');
  } else {
    const ct = String(ms.contentType || '');
    if (ms.status !== 200) reasons.push(`main bundle ${ms.url || '?'} answered HTTP ${ms.status ?? '?'}`);
    if (!/javascript|ecmascript/i.test(ct)) reasons.push(`main bundle ${ms.url || '?'} served as '${ct || '<none>'}' (not JavaScript — the rewrite answered, the bundle is gone)`);
  }
  if (!obs.rootFound) reasons.push('app root element not found (BLANK)');
  else if (!(obs.rootChildren > 0) || !(obs.rootTextLen >= minText)) {
    reasons.push(`app root rendered nothing (BLANK: ${obs.rootChildren ?? 0} child element(s), ${obs.rootTextLen ?? 0} visible char(s); need >= 1 and >= ${minText})`);
  }
  const errs = Array.isArray(obs.pageErrors) ? obs.pageErrors : [];
  for (const e of errs) {
    const msg = String(e);
    if (ignore.some((s) => msg.includes(s))) notes.push(`ignored page error: ${msg.slice(0, 200)}`);
    else reasons.push(`uncaught page error: ${msg.slice(0, 300)}`);
  }
  return { ok: reasons.length === 0, reasons, notes };
}

export function parseConfig(argv, env) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') flags.check = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else flags[a.slice(2)] = argv[++i];
    }
  }
  const pick = (flag, envKey, dflt) => (flags[flag] ?? env[envKey] ?? '') !== '' ? (flags[flag] ?? env[envKey]) : dflt;
  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number (got '${v}')`);
    return n;
  };
  const list = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);
  const base = String(pick('base', 'BASE', '')).replace(/\/+$/, '');
  const routes = list(pick('routes', 'OPENWOP_SMOKE_ROUTES', '/'));
  for (const r of routes) if (!r.startsWith('/')) throw new Error(`route '${r}' must start with '/'`);
  return {
    check: !!flags.check,
    base,
    routes,
    root: String(pick('root', 'OPENWOP_SMOKE_ROOT_SELECTOR', '#root')),
    timeoutS: num(pick('timeout-s', 'OPENWOP_SMOKE_TIMEOUT_S', '20'), 'timeout-s'),
    minText: num(pick('min-text', 'OPENWOP_SMOKE_MIN_TEXT', '1'), 'min-text'),
    attempts: Math.max(1, Math.floor(num(pick('attempts', 'OPENWOP_SMOKE_ATTEMPTS', '2'), 'attempts'))),
    retryWaitS: num(pick('retry-wait-s', 'OPENWOP_SMOKE_RETRY_WAIT_S', '10'), 'retry-wait-s'),
    ignoreErrors: list(pick('ignore-error', 'OPENWOP_SMOKE_IGNORE_ERRORS', '')),
    probeCmd: env.OPENWOP_SMOKE_PROBE_CMD || '',
  };
}

/**
 * The repo's pinned Playwright whose Chromium is installed, or an Error saying
 * why not (never installs). Root `node_modules` first (the pin browse.sh uses),
 * then `frontend/react`'s (the e2e pin — present in every deploy tree, because
 * deploy.sh requires the frontend's install, and usually the one whose browser
 * the machine already has).
 */
export function loadPinnedPlaywright(repoRoot) {
  const why = [];
  const seen = new Set();
  for (const dir of [repoRoot, join(repoRoot, 'frontend', 'react')]) {
    const req = createRequire(join(dir, 'package.json'));
    let pw;
    let at;
    try { at = req.resolve('playwright'); } catch { why.push(`${dir}: no pinned Playwright (npm ci there)`); continue; }
    // frontend/react without its own install resolves UP to the root copy: same pin, already judged.
    if (seen.has(at)) continue;
    seen.add(at);
    try { pw = req('playwright'); } catch { why.push(`${dir}: Playwright did not load`); continue; }
    try { req('node:fs').accessSync(pw.chromium.executablePath()); } catch {
      why.push(`${dir}: Playwright's Chromium is not installed (PLAYWRIGHT_SKIP_BROWSER_GC=1 node node_modules/playwright/cli.js install chromium — never a bare \`npx playwright install\`)`);
      continue;
    }
    pw.__smokeFrom = dir;
    return pw;
  }
  return new Error(why.join('; '));
}

/** One route in a real browser. Returns an observation for judgeRoute. */
export async function probeRoute(browser, url, rootSel, timeoutMs) {
  const ctx = await browser.newContext({ userAgent: BROWSER_UA });
  const page = await ctx.newPage();
  const pageErrors = [];
  const scripts = new Map();
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
  page.on('response', (r) => {
    if (r.request().resourceType() === 'script') scripts.set(r.url(), { status: r.status(), contentType: r.headers()['content-type'] || '' });
  });
  const obs = { url, docStatus: null, mainScript: null, rootFound: false, rootChildren: 0, rootTextLen: 0, pageErrors };
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    obs.docStatus = resp ? resp.status() : null;
    // The main bundle: the document's first module script with a src.
    const src = await page.evaluate(() => {
      const s = document.querySelector('script[type="module"][src]');
      return s ? s.src : null;
    });
    // Blank = the root never fills. Wait for it; time out into the observation.
    await page.waitForFunction(({ sel }) => {
      const el = document.querySelector(sel);
      return !!el && el.childElementCount > 0 && (el.innerText || '').trim().length > 0;
    }, { sel: rootSel }, { timeout: timeoutMs }).catch(() => {});
    // A short settle so an error thrown just after first paint is seen.
    await page.waitForTimeout(1000);
    if (src) {
      let seen = scripts.get(src);
      if (!seen) {
        // Not observed (cached or blocked): ask for it directly with the same agent.
        const r = await ctx.request.get(src).catch(() => null);
        seen = r ? { status: r.status(), contentType: r.headers()['content-type'] || '' } : { status: null, contentType: '' };
      }
      obs.mainScript = { url: src, ...seen };
    }
    const root = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el ? { children: el.childElementCount, text: (el.innerText || '').trim().length } : null;
    }, rootSel);
    if (root) { obs.rootFound = true; obs.rootChildren = root.children; obs.rootTextLen = root.text; }
  } catch (e) {
    obs.probeError = String(e && e.message ? e.message : e).split('\n')[0];
  } finally {
    await ctx.close().catch(() => {});
  }
  return obs;
}

function probeViaCmd(cmd, url, rootSel, timeoutMs) {
  const r = spawnSync(cmd, [url, rootSel, String(timeoutMs)], { encoding: 'utf8', timeout: timeoutMs + 30000 });
  if (r.status !== 0) return { probeError: `probe command exited ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}` };
  try { return JSON.parse(r.stdout); } catch { return { probeError: 'probe command printed no JSON' }; }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

export async function runSmoke(cfg, repoRoot, log = (s) => process.stdout.write(`${s}\n`)) {
  if (!cfg.base || !/^https?:\/\//.test(cfg.base)) { log(`  smoke     CANNOT RUN — no BASE url (got '${cfg.base}')`); return 2; }
  let browser = null;
  let probe;
  if (cfg.probeCmd) {
    probe = async (url) => probeViaCmd(cfg.probeCmd, url, cfg.root, cfg.timeoutS * 1000);
  } else {
    const pw = loadPinnedPlaywright(repoRoot);
    if (pw instanceof Error) { log(`  smoke     CANNOT RUN — ${pw.message}`); return 2; }
    if (cfg.check) { log(`  smoke     ready    (Playwright from ${pw.__smokeFrom})`); return 0; }
    try { browser = await pw.chromium.launch({ headless: true }); } catch (e) {
      log(`  smoke     CANNOT RUN — Chromium did not launch: ${String(e && e.message ? e.message : e).split('\n')[0]}`); return 2;
    }
    probe = (url) => probeRoute(browser, url, cfg.root, cfg.timeoutS * 1000);
  }
  if (cfg.check) return 0;
  let failed = 0;
  try {
    for (const route of cfg.routes) {
      let verdict; let attempt = 0;
      while (true) {
        attempt++;
        const sep = route.includes('?') ? '&' : '?';
        const obs = await probe(`${cfg.base}${route}${sep}smoke=${Date.now()}`);
        verdict = judgeRoute(obs, cfg);
        if (verdict.ok || attempt >= cfg.attempts) break;
        log(`  smoke     retry    ${route} (attempt ${attempt}/${cfg.attempts}: ${verdict.reasons[0]})`);
        await sleep(cfg.retryWaitS * 1000);
      }
      for (const n of verdict.notes) log(`            note     ${route}: ${n}`);
      if (verdict.ok) log(`  smoke     OK       ${route}${attempt > 1 ? ` (after ${attempt} attempts)` : ''}`);
      else { failed++; log(`  smoke     FAIL     ${route} — ${verdict.reasons.join('; ')}`); }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return failed ? 1 : 0;
}

if (isEntryModule(import.meta.url)) {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  let cfg;
  try { cfg = parseConfig(process.argv.slice(2), process.env); } catch (e) {
    console.log(`  smoke     CANNOT RUN — ${e.message}`); process.exit(2);
  }
  runSmoke(cfg, repoRoot).then((rc) => process.exit(rc), (e) => { console.log(`  smoke     CANNOT RUN — ${e && e.message}`); process.exit(2); });
}
