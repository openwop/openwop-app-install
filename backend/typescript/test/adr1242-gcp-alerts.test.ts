/**
 * ADR 1242 D6/D9 item 7 (P2) — `deploy/gcp/alerts.sh`, run against a fake
 * `gcloud` and a fake `curl` (offline; the `test-release-bus.sh` pattern, as a
 * vitest file so the gate runs it).
 *
 * SABOTAGE RECIPE (P2 row; commit first, restore by copy):
 *  A — rename the emitted msg in `alertPass.ts` (`log.error('app_alert'` and
 *      `log.warn('app_alert'`) to `app_alert_v2`, but not the script.
 *      Expected red: "item 7: the script's msgs are the ones the app writes".
 *  B — in `alerts.sh`, set `A1_OBJECTIVE="0.99"`.
 *      Expected red: "item 7: A1's threshold is SLO_CATALOG's".
 *  C — in `alerts.sh`, drop the `[ "$CONFIRM" = "1" ] || return 0` in `mon`.
 *      Expected red: "a dry run calls nothing".
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALERT_CATALOG, ALERT_TEST_SIGNALS } from '../src/features/data-health/alertCatalog.js';
import { SLO_CATALOG } from '../src/observability/sloProjection.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = join(ROOT, 'deploy', 'gcp', 'alerts.sh');
const SCRIPT_TEXT = readFileSync(SCRIPT, 'utf8');
const SECRET = 'sekret-token-0123456789abcdef0123456789abcdef';
const EMAIL = 'ops-inbox@example.invalid';

let tmp = '';
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'adr1242-gcp-'));
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  mkdirSync(join(tmp, 'bodies'));
  // Every call is logged one per line. A body passed as @file or
  // --config-from-file is copied aside so the test can read what was sent.
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "$FAKE_DIR/calls"\nfor a in "$@"; do case "$a" in @*) f="\${a#@}";; --config-from-file=*) f="\${a#--config-from-file=}";; *) f="";; esac; [ -n "$f" ] && n=$(ls "$FAKE_DIR/bodies" | wc -l | tr -d ' '); cp "$f" "$FAKE_DIR/bodies/$(printf %04d "$n")-$(basename "$f")"; done\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake('gcloud', `case "$*" in
  "auth print-access-token") echo fake-access-token ;;
  "secrets versions access"*) printf '%s' "${SECRET}" ;;
  "run services describe"*) echo https://svc-abc.a.run.app ;;
  "scheduler jobs describe"*) [ -n "$FAKE_JOB_EXISTS" ] || exit 1 ;;
  "scheduler jobs "*) if [ -n "$FAKE_SCHED_FAIL" ]; then echo "ERROR: unrecognized arguments: $*" >&2; exit 2; fi ;;
  *" describe "*) exit 1 ;;
esac
exit 0`);
  fake('curl', `case "$*" in
  *notificationChannels*"-X POST"*|*"-X POST"*notificationChannels*) echo '{"name":"projects/p/notificationChannels/77"}' ;;
  *) echo '{}' ;;
esac
exit 0`);
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

function run(args: string[] = [], extra: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${join(tmp, 'bin')}:${process.env.PATH ?? ''}`,
      HOME: tmp, FAKE_DIR: tmp,
      OPENWOP_GCP_PROJECT: 'p', OPENWOP_RUN_SERVICE: 'svc', OPENWOP_RUN_REGION: 'us-central1', OPENWOP_ALERT_EMAIL: EMAIL,
      ...extra,
    },
  });
  const calls = existsSync(join(tmp, 'calls')) ? readFileSync(join(tmp, 'calls'), 'utf8').trim().split('\n') : [];
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls };
}
function bodies(suffix: string): string[] {
  return readdirSync(join(tmp, 'bodies')).filter((f) => f.endsWith(suffix)).sort().map((f) => readFileSync(join(tmp, 'bodies', f), 'utf8'));
}
type Policy = {
  displayName: string; severity: string; notificationChannels: string[];
  conditions: Array<{ conditionThreshold?: { filter: string }; conditionAbsent?: { duration: string } }>;
};
function policies(): Policy[] {
  return readdirSync(join(tmp, 'bodies')).filter((f) => /policy-/.test(f)).map((f) => JSON.parse(readFileSync(join(tmp, 'bodies', f), 'utf8')) as Policy)
    .sort((x, y) => x.displayName.localeCompare(y.displayName));
}

describe('ADR 1242 P2 — deploy/gcp/alerts.sh', () => {
  it('a dry run calls nothing, prints every resource, and never prints the address', () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain('mode: dry-run');
    for (const m of ['openwop_app_alert', 'openwop_app_alert_heartbeat', 'openwop_tenant_scope_refused']) {
      expect(r.out).toContain(`+ gcloud logging metrics create ${m} `);
    }
    expect(r.out.match(/\+ POST https:\/\/monitoring\.googleapis\.com\/v3\/projects\/p\/alertPolicies/g)).toHaveLength(4);
    expect(r.out).toContain('+ gcloud scheduler jobs create http openwop-alerts-evaluate');
    expect(r.out).not.toContain(EMAIL);
    const removed = run(['--remove']);
    expect(removed.status, removed.out).toBe(0);
    expect(removed.calls).toEqual([]);
  });

  it('confirmed: three metrics, the label-free refusal metric, four policies on the channel, one job', () => {
    const r = run([], { OPENWOP_DEPLOY_CONFIRM: '1' });
    expect(r.status, r.out).toBe(0);
    const [alert, beat, refused] = [bodies('openwop_app_alert.yaml')[0]!, bodies('openwop_app_alert_heartbeat.yaml')[0]!, bodies('openwop_tenant_scope_refused.yaml')[0]!];
    expect(alert).toContain(`jsonPayload.msg="app_alert" AND jsonPayload.state!="resolved"`);
    expect(alert).toContain('resource.labels.service_name="svc"');
    expect(alert).toContain('alert_severity: EXTRACT(jsonPayload.alertSeverity)');
    expect(beat).toContain('jsonPayload.msg="app_alert_heartbeat"');
    expect(refused).toContain('jsonPayload.msg="tenant_scope_refused"');
    expect(refused).not.toMatch(/^\s*(labelExtractors|labels):/m);
    expect(alert).toMatch(/^labelExtractors:/m); // control: the same check sees labels where they are
    expect(r.calls.filter((c) => c.startsWith('gcloud logging metrics create'))).toHaveLength(3);

    const ps = policies();
    expect(ps.map((p) => [p.displayName, p.severity])).toEqual([
      ['openwop A1 HTTP availability', 'CRITICAL'],
      ['openwop data alert page', 'CRITICAL'],
      ['openwop data alert ticket', 'WARNING'],
      ['openwop data evaluator silent', 'CRITICAL'],
    ]);
    for (const p of ps) expect(p.notificationChannels).toEqual(['projects/p/notificationChannels/77']);
    const bySev = Object.fromEntries(ps.filter((p) => /data alert (page|ticket)/.test(p.displayName)).map((p) => [p.displayName.split(' ').pop(), p.conditions[0]!.conditionThreshold!]));
    expect(bySev.page.filter).toContain('metric.label.alert_severity="page"');
    expect(bySev.ticket.filter).toContain('metric.label.alert_severity="ticket"');
    expect(ps.find((p) => /silent/.test(p.displayName))!.conditions[0]!.conditionAbsent!.duration).toBe('2700s');

    const channel = bodies('channel.json');
    expect(channel).toHaveLength(1);
    expect(JSON.parse(channel[0]!)).toEqual({ type: 'email', displayName: 'openwop data alerts', labels: { email_address: EMAIL } });

    const job = r.calls.filter((c) => c.startsWith('gcloud scheduler jobs create http openwop-alerts-evaluate'));
    expect(job).toHaveLength(1);
    expect(job[0]).toContain('--uri=https://svc-abc.a.run.app/host/openwop-app/data-health/alerts/evaluate');
    expect(job[0]).toContain('--schedule=*/15 * * * *');
    expect(job[0]).toContain(`--headers=Authorization=Bearer ${SECRET},OpenWOP-Version=2`);
    // The token reaches the job and nothing else, and is never printed.
    expect(r.out).not.toContain(SECRET);
    expect(r.out).not.toContain(EMAIL);
  });

  it('a re-run updates the job with --update-headers, never --headers (review on #6885)', () => {
    const r = run([], { OPENWOP_DEPLOY_CONFIRM: '1', FAKE_JOB_EXISTS: '1' });
    expect(r.status, r.out).toBe(0);
    const job = r.calls.filter((c) => c.startsWith('gcloud scheduler jobs update http openwop-alerts-evaluate'));
    expect(job).toHaveLength(1);
    expect(job[0]).toContain(`--update-headers=Authorization=Bearer ${SECRET},OpenWOP-Version=2`);
    expect(job[0]).not.toContain(' --headers=');
    expect(r.calls.some((c) => c.startsWith('gcloud scheduler jobs create'))).toBe(false);
    expect(r.out).not.toContain(SECRET);
  });

  it('a gcloud error on the job is printed redacted and exits 1 (review on #6885)', () => {
    const r = run([], { OPENWOP_DEPLOY_CONFIRM: '1', FAKE_SCHED_FAIL: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('unrecognized arguments');
    expect(r.out).toContain('Bearer <redacted>');
    expect(r.out).not.toContain(SECRET);
  });

  it('refuses a token secret under 32 characters, before the job is written', () => {
    writeFileSync(join(tmp, 'bin', 'gcloud'), readFileSync(join(tmp, 'bin', 'gcloud'), 'utf8').replace(SECRET, 'short'));
    const r = run([], { OPENWOP_DEPLOY_CONFIRM: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('fewer than 32 characters');
    expect(r.calls.some((c) => c.startsWith('gcloud scheduler jobs create'))).toBe(false);
  });

  it('missing configuration is exit 2 with no calls', () => {
    const r = run([], { OPENWOP_ALERT_EMAIL: '' });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
    expect(run(['--nope']).status).toBe(2);
  });
});

describe('ADR 1242 D9 item 7 — gcp pack parity', () => {
  const src = (rel: string) => readFileSync(join(ROOT, 'backend', 'typescript', 'src', rel), 'utf8');
  const scriptVar = (name: string) => new RegExp(`^${name}="([^"]+)"$`, 'm').exec(SCRIPT_TEXT)?.[1];

  it("item 7: the script's msgs are the ones the app writes", () => {
    const pass = src('features/data-health/alertPass.ts');
    expect(scriptVar('ALERT_MSG')).toBe('app_alert');
    expect(pass).toContain(`log.error('${scriptVar('ALERT_MSG')}', fields)`);
    expect(pass).toContain(`log.warn('${scriptVar('ALERT_MSG')}', fields)`);
    expect(pass).toContain(`log.info('${scriptVar('HEARTBEAT_MSG')}',`);
    expect(ALERT_CATALOG.some((s) => s.source.kind === 'log' && s.source.msg === scriptVar('REFUSED_MSG'))).toBe(true);
  });

  it('item 7: the severities are exactly page and ticket', () => {
    expect([...new Set(ALERT_TEST_SIGNALS.map((s) => s.severity))].sort()).toEqual(['page', 'ticket']);
    expect([...SCRIPT_TEXT.matchAll(/lines\('(\w+)', '(\w+)'\)/g)].map((m) => [m[1], m[2]])).toEqual([['page', 'CRITICAL'], ['ticket', 'WARNING']]);
  });

  it("item 7: A1's threshold is SLO_CATALOG's", () => {
    const a1 = SLO_CATALOG.find((s) => s.id === 'A1')!;
    expect(a1.objective.kind).toBe('ratio_min');
    expect(Number(scriptVar('A1_OBJECTIVE'))).toBe((a1.objective as { value: number }).value);
    expect(a1.severity).toBe('page'); // and the script files A1 as CRITICAL
    expect(SCRIPT_TEXT).toMatch(/displayName: 'openwop A1 HTTP availability',\n\s+severity: 'CRITICAL'/);
  });

  it("item 7: the gcp README's Alerts line is one of the two D7 forms", () => {
    const lines = readFileSync(join(ROOT, 'deploy', 'gcp', 'README.md'), 'utf8').split('\n').filter((l) => l.startsWith('Alerts: '));
    expect(lines).toHaveLength(1);
    const delivered = /^Alerts: delivered by `[^`]+`, tested `\d{4}-\d{2}-\d{2}`, record `docs\/qualification\/alert-drills\/([^`]+)`$/.exec(lines[0]!);
    expect(delivered !== null || /^Alerts: unobservable on this pack until .+\.$/.test(lines[0]!), lines[0]).toBe(true);
    if (delivered) expect(existsSync(join(ROOT, 'docs', 'qualification', 'alert-drills', delivered[1]!))).toBe(true);
  });
});
