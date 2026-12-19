/**
 * ADR 1242 D6/D7 (P5b) — `scripts/alert-notify.mjs`, the notifier, and the
 * Compose overlay that runs it.
 *
 * The notifier is run as a real process against two local servers: a fake app
 * (the alerts routes) and a fake webhook. Each run gets an explicit, minimal
 * environment, so the gate's own OPENWOP_IN_GATE=1 is present only where a case
 * sets it.
 *
 * SABOTAGE RECIPE (P5b row; commit first, restore by copy):
 *  A — in `alert-notify.mjs` `main`, delete the `return 4;` of the gate check.
 *      Expected red: "refuses under OPENWOP_IN_GATE or CI".
 *  B — in `plan`, drop `&& !silent.has(a.signal)`.
 *      Expected red: "a silenced signal is not posted…".
 *  C — in `plan`, drop the `posted[k] === undefined &&` test.
 *      Expected red: "posts a firing alert once…".
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'alert-notify.mjs');
const OVERLAY = join(ROOT, 'deploy', 'compose', 'docker-compose.alerts.yml');
const README = join(ROOT, 'deploy', 'compose', 'README.md');
const TOKEN = 'tok-alert-notify-0123456789abcdef0123456789';

type Alert = { signal: string; severity: 'page' | 'ticket'; scope: 'install' | 'instance'; state: 'firing'; since: string | null };

let app: http.Server;
let hook: http.Server;
let appBase = '';
let hookUrl = '';
let work = '';
let firing: Alert[] = [];
let appStatus = 200;
let appBody: unknown = null;
let hookStatus = 200;
const appSeen: Array<{ method?: string; url?: string; auth?: string }> = [];
const posts: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  app = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      appSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(404); res.end('{}'); return; }
      if (req.method === 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ran":true}'); return; }
      res.writeHead(appStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(appBody ?? { evaluatedAt: '2026-12-17T12:00:00.000Z', slotStartMs: 1, tier: 'small-team', alerts: firing }));
    });
  });
  hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      if (hookStatus === 200) posts.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(hookStatus); res.end();
    });
  });
  await Promise.all([app, hook].map((s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))));
  appBase = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/topic`;
});
afterAll(async () => {
  await Promise.all([app, hook].map((s) => new Promise<void>((r) => s.close(() => r()))));
});
beforeEach(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  work = mkdtempSync(join(tmpdir(), 'adr1242-notify-'));
  firing = []; appStatus = 200; hookStatus = 200; appBody = null;
  appSeen.length = 0; posts.length = 0;
});

function run(args: string[] = [], extra: Record<string, string> = {}): Promise<{ status: number | null; out: string }> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? work,
    OPENWOP_ALERTS_URL: appBase, OPENWOP_ALERTS_TOKEN: TOKEN, OPENWOP_ALERT_WEBHOOK_URL: hookUrl,
    OPENWOP_ALERT_STATE_FILE: join(work, 'state.json'), OPENWOP_ALERT_SILENCES: join(work, 'silences.json'),
    ...extra,
  };
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], { env });
    let out = '';
    p.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    p.stderr.on('data', (c: Buffer) => { out += c.toString(); });
    p.on('close', (status) => resolve({ status, out }));
  });
}

const A: Alert = { signal: 'data.secrets.unreadable', severity: 'page', scope: 'install', state: 'firing', since: '2026-12-17T11:45:00.000Z' };
const B: Alert = { signal: 'data.pool.pressure', severity: 'ticket', scope: 'instance', state: 'firing', since: '2026-12-17T11:50:00.000Z' };

describe('ADR 1242 D6 — scripts/alert-notify.mjs', () => {
  it('refuses under OPENWOP_IN_GATE or CI: exit 4, and neither the app nor the webhook is called', async () => {
    firing = [A];
    const markers: Array<Record<string, string>> = [{ OPENWOP_IN_GATE: '1' }, { CI: 'true' }];
    for (const m of markers) {
      for (const args of [[], ['--silence', 'data.pool.pressure', '--for', '1h']]) {
        const r = await run(args, m);
        expect(r.status, `${JSON.stringify(m)} ${args.join(' ')}\n${r.out}`).toBe(4);
        expect(r.out).toContain('nothing was sent');
      }
    }
    expect(appSeen).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('asks for a pass, then reads the state, with the token; never prints the token', async () => {
    const r = await run();
    expect(r.status, r.out).toBe(0);
    expect(appSeen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST /host/openwop-app/data-health/alerts/evaluate',
      'GET /host/openwop-app/data-health/alerts',
    ]);
    expect(appSeen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(r.out).not.toContain(TOKEN);
  });

  it('posts a firing alert once, and its end once', async () => {
    firing = [A, B];
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state, p.severity, p.scope])).toEqual([
      ['data.secrets.unreadable', 'firing', 'page', 'install'],
      ['data.pool.pressure', 'firing', 'ticket', 'instance'],
    ]);
    expect(String(posts[0]!.text)).toMatch(/^\[PAGE\] data\.secrets\.unreadable firing since 2026-12-17T11:45:00\.000Z on http/);
    posts.length = 0;
    expect((await run()).status).toBe(0);
    expect(posts).toEqual([]);
    firing = [B];
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state])).toEqual([['data.secrets.unreadable', 'resolved']]);
    // A new firing of the same signal (a new `since`) is a new alert.
    posts.length = 0;
    firing = [B, { ...A, since: '2026-12-18T09:00:00.000Z' }];
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state])).toEqual([['data.secrets.unreadable', 'firing']]);
  });

  it('a silenced signal is not posted while silenced, and is posted when the silence ends', async () => {
    firing = [A];
    writeFileSync(join(work, 'silences.json'), JSON.stringify({ 'data.secrets.unreadable': new Date(Date.now() + 3_600_000).toISOString() }));
    expect((await run()).status).toBe(0);
    expect(posts).toEqual([]);
    writeFileSync(join(work, 'silences.json'), JSON.stringify({ 'data.secrets.unreadable': new Date(Date.now() - 1000).toISOString() }));
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state])).toEqual([['data.secrets.unreadable', 'firing']]);
  });

  it('--silence / --unsilence edit the silences file', async () => {
    expect((await run(['--silence', 'data.pool.pressure', '--for', '2h'])).status).toBe(0);
    const s = JSON.parse(readFileSync(join(work, 'silences.json'), 'utf8')) as Record<string, string>;
    expect(Date.parse(s['data.pool.pressure']!) - Date.now()).toBeGreaterThan(7_100_000);
    expect((await run(['--unsilence', 'data.pool.pressure'])).status).toBe(0);
    expect(JSON.parse(readFileSync(join(work, 'silences.json'), 'utf8'))).toEqual({});
    expect((await run(['--silence', 'data.pool.pressure', '--for', 'soon'])).status).toBe(2);
    expect(appSeen).toEqual([]);
  });

  it('a backend that does not answer is one page per outage, resolved when it answers; it never resolves what it cannot read', async () => {
    firing = [A];
    expect((await run()).status).toBe(0);
    posts.length = 0;
    appStatus = 503;
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state, p.severity])).toEqual([['notifier.backend-unreachable', 'firing', 'page']]);
    posts.length = 0;
    expect((await run()).status).toBe(0);
    expect(posts).toEqual([]); // still down: no second page, and A is not "resolved"
    appStatus = 200;
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state])).toEqual([['notifier.backend-unreachable', 'resolved']]);
  });

  it('a 200 it cannot fully read never resolves anything (review on #6884)', async () => {
    firing = [A];
    expect((await run()).status).toBe(0);
    const bodies: unknown[] = [{ evaluatedAt: null }, { alerts: 'none' }, { alerts: [{ signal: 'data.x', severity: 'urgent' }] }];
    for (const b of bodies) {
      posts.length = 0;
      appBody = b;
      const r = await run();
      expect(r.status, r.out).toBe(0);
      expect(posts.filter((p) => p.state === 'resolved'), JSON.stringify(b)).toEqual([]);
    }
    expect(JSON.parse(readFileSync(join(work, 'state.json'), 'utf8')).posted).toHaveProperty(['install|data.secrets.unreadable|2026-12-17T11:45:00.000Z']);
  });

  it('a wrong token reads as unreachable, with a hint; a failed webhook post exits 1 and is retried', async () => {
    const wrong = await run([], { OPENWOP_ALERTS_TOKEN: 'not-the-token-0123456789abcdef0123' });
    expect(wrong.out).toContain('alerts token does not match');
    expect(posts.map((p) => p.signal)).toEqual(['notifier.backend-unreachable']);
    rmSync(join(work, 'state.json'));
    posts.length = 0;
    firing = [A];
    hookStatus = 500;
    expect((await run()).status).toBe(1);
    hookStatus = 200;
    expect((await run()).status).toBe(0);
    expect(posts.map((p) => [p.signal, p.state])).toEqual([['data.secrets.unreadable', 'firing']]);
  });

  it('bad configuration is exit 2 and calls nothing', async () => {
    const bad: Array<Record<string, string>> = [{ OPENWOP_ALERTS_URL: '' }, { OPENWOP_ALERT_WEBHOOK_URL: 'mailto:x@y' }, { OPENWOP_ALERTS_TOKEN: '' }];
    for (const extra of bad) {
      expect((await run([], extra)).status, JSON.stringify(extra)).toBe(2);
    }
    expect((await run(['--nope'])).status).toBe(2);
    expect(appSeen).toEqual([]);
  });
});

describe('ADR 1242 D6 — the Compose overlay and README', () => {
  const overlay = readFileSync(OVERLAY, 'utf8');

  it('declares the delivery, requires the token and the webhook, and mounts the notifier read-only', () => {
    expect(overlay).toContain('OPENWOP_ALERT_DELIVERY: notifier');
    expect(overlay.match(/OPENWOP_ALERTS_TOKEN: \$\{OPENWOP_ALERTS_TOKEN:\?/g)).toHaveLength(2);
    expect(overlay).toContain('OPENWOP_ALERT_WEBHOOK_URL: ${OPENWOP_ALERT_WEBHOOK_URL:?');
    expect(overlay).toContain('../../scripts/alert-notify.mjs:/notify/alert-notify.mjs:ro');
    expect(overlay).toContain('OPENWOP_ALERTS_URL: http://backend:8080');
  });

  it('the sidecar has no entrypoint override, so the documented silence command reaches the script (review on #6884)', () => {
    const service = overlay.slice(overlay.indexOf('  alert-notify:'), overlay.indexOf('\nvolumes:'));
    expect(service).not.toMatch(/^\s*entrypoint:/m);
    expect(service).toMatch(/command:\n\s+- \/bin\/sh\n\s+- -c\n/);
    // Both places that document the silence command use `run --rm alert-notify node <script> --silence`.
    for (const text of [overlay, readFileSync(README, 'utf8')]) {
      expect(text.replace(/\\\n[#\s]*/g, '')).toMatch(/run --rm alert-notify\s+node \/notify\/alert-notify\.mjs --silence /);
    }
  });

  it('the README states one of the two D7 forms, and never "delivered" without a drill record', () => {
    const lines = readFileSync(README, 'utf8').split('\n').filter((l) => l.startsWith('Alerts: '));
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    const delivered = /^Alerts: delivered by `[^`]+`, tested `\d{4}-\d{2}-\d{2}`, record `docs\/qualification\/alert-drills\/([^`]+)`$/.exec(line);
    const unobservable = /^Alerts: unobservable on this pack until .+\.$/.test(line);
    expect(delivered !== null || unobservable, line).toBe(true);
    if (delivered) expect(() => readFileSync(join(ROOT, 'docs', 'qualification', 'alert-drills', delivered[1]!))).not.toThrow();
  });
});
