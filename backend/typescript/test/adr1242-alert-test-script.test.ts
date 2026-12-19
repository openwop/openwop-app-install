/**
 * ADR 1242 D7 (P5) — `scripts/alert-test.sh`: sends the two test alerts, reports
 * their receipt, and refuses under a gate marker without touching the network.
 *
 * Each run gets an explicit, minimal environment (PATH and HOME only), so the
 * gate's own `OPENWOP_IN_GATE=1` (scripts/ci.sh) is present only where a case
 * sets it.
 *
 * SABOTAGE (P5 row): in `scripts/alert-test.sh`, delete the `exit 4` line of
 * the gate check. Expected red: "refuses under OPENWOP_IN_GATE or CI".
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'alert-test.sh');
const TOKEN = 'tok-alert-test-script';
const AT = '2026-12-17T14:00:00.000Z';

let server: http.Server;
let base = '';
const seen: Array<{ method: string | undefined; url: string | undefined; auth: string | undefined; body: string }> = [];
let answer: { status: number; body: unknown } = { status: 200, body: { emitted: true, at: AT, signals: [] } };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
beforeEach(() => {
  seen.length = 0;
  answer = { status: 200, body: { emitted: true, at: AT, signals: [] } };
});

function run(args: string[], extra: Record<string, string> = {}): Promise<{ status: number | null; out: string; stdout: string }> {
  return new Promise((resolve) => {
    const p = spawn('bash', [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', ...extra } });
    let out = '';
    let stdout = '';
    p.stdout.on('data', (c: Buffer) => { out += c.toString(); stdout += c.toString(); });
    p.stderr.on('data', (c: Buffer) => { out += c.toString(); });
    p.on('close', (status) => resolve({ status, out, stdout }));
  });
}

describe('ADR 1242 D7 — scripts/alert-test.sh', () => {
  it('refuses under OPENWOP_IN_GATE or CI: exit 4, and nothing reaches the app', async () => {
    const markers: Array<Record<string, string>> = [{ OPENWOP_IN_GATE: '1' }, { OPENWOP_IN_GATE: 'true' }, { CI: 'true' }];
    for (const marker of markers) {
      for (const args of [['--url', base], ['--url', base, '--report', '--at', AT, '--page', AT, '--ticket', AT], []]) {
        const r = await run(args, { OPENWOP_TOKEN: TOKEN, ...marker });
        expect(r.status, `${JSON.stringify(marker)} ${args.join(' ')}\n${r.out}`).toBe(4);
        expect(r.out).toContain('nothing was sent');
      }
    }
    expect(seen).toEqual([]);
  });

  it('OPENWOP_IN_GATE=0 is not a gate', async () => {
    const r = await run(['--url', base], { OPENWOP_TOKEN: TOKEN, OPENWOP_IN_GATE: '0' });
    expect(r.status, r.out).toBe(0);
    expect(seen).toHaveLength(1);
  });

  it('sends: one POST to the test-alert route with the bearer; prints the time and the report command, never the token', async () => {
    const r = await run(['--url', `${base}/`], { OPENWOP_TOKEN: TOKEN });
    expect(r.status, r.out).toBe(0);
    expect(r.stdout.trim()).toBe(AT);
    expect(r.out).toContain(`--report --at ${AT}`);
    expect(r.out).not.toContain(TOKEN);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/host/openwop-app/data-health/test-alert', auth: `Bearer ${TOKEN}` });
  });

  it('reports: exactly { kind: "alert-test", at, receivedAt: { page, ticket } } to the observations route', async () => {
    const page = '2026-12-17T14:00:40Z';
    const ticket = '2026-12-17T14:05:10Z';
    const r = await run(['--url', base, '--report', '--at', AT, '--page', page, '--ticket', ticket], { OPENWOP_TOKEN: TOKEN });
    expect(r.status, r.out).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/host/openwop-app/data-health/recovery-observations');
    expect(JSON.parse(seen[0]!.body)).toEqual({ kind: 'alert-test', at: AT, receivedAt: { page, ticket } });
  });

  it('the app refusing is exit 1, with its reason; bad usage is exit 2 and sends nothing', async () => {
    answer = { status: 429, body: { error: 'rate_limited', message: 'A test alert was sent less than 5 minutes ago.' } };
    const refused = await run(['--url', base], { OPENWOP_TOKEN: TOKEN });
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toContain('less than 5 minutes');
    seen.length = 0;
    for (const args of [[], ['--url', 'ftp://x'], ['--url', base, '--report', '--at', AT], ['--url', base, '--nope'], ['--url', base, '--report', '--at', 'x"y', '--page', AT, '--ticket', AT]]) {
      const r = await run(args, { OPENWOP_TOKEN: TOKEN });
      expect(r.status, `${args.join(' ')}\n${r.out}`).toBe(2);
    }
    expect(seen).toEqual([]);
    const noToken = await run(['--url', base]);
    expect(noToken.status).toBe(1);
    expect(noToken.out).toContain('OPENWOP_TOKEN');
  });
});
