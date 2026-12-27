/**
 * ADR 1242 P6 / D9 item 7 — the aws and azure alert templates, read as text
 * (no CI here runs terraform or bicep; the `adr1201-deploy-pack-tiers` style).
 *
 * SABOTAGE RECIPE (P6 row; commit first, restore by copy):
 *  A — default `enable_alerts` to `true` in `deploy/aws/alerts.tf`.
 *      Expected red: "aws: off by default; every resource is behind the switch".
 *  B — add `dimensions = { path = "$.path" }` to the tenant_scope_refused filter.
 *      Expected red: "aws: msgs, severities, the label-free refusal metric and A1".
 *  C — in `deploy/azure/main.bicep`, default `enableAlerts` to `true`.
 *      Expected red: "azure: off by default, a module of main.bicep".
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALERT_CATALOG } from '../src/features/data-health/alertCatalog.js';
import { ALERT_DELIVERY_FORMS } from '../src/features/data-health/service.js';
import { SLO_CATALOG } from '../src/observability/sloProjection.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const TF = read('deploy/aws/alerts.tf');
const AWS_MAIN = read('deploy/aws/main.tf');
const BICEP = read('deploy/azure/alerts.bicep');
const AZ_MAIN = read('deploy/azure/main.bicep');
const PASS = read('backend/typescript/src/features/data-health/alertPass.ts');
const A1 = SLO_CATALOG.find((s) => s.id === 'A1')!;

/** A resource block's body, from its header to the next top-level `resource`/`data`/`variable`. */
function blocks(text: string): Array<{ header: string; body: string }> {
  const out: Array<{ header: string; body: string }> = [];
  const re = /^(resource|data|variable|locals|module)\b[^\n]*\{/gm;
  const starts = [...text.matchAll(re)].map((m) => m.index!);
  for (let i = 0; i < starts.length; i++) {
    const chunk = text.slice(starts[i], starts[i + 1] ?? text.length);
    out.push({ header: chunk.split('\n')[0]!, body: chunk });
  }
  return out;
}

describe('ADR 1242 P6 — aws alerts.tf', () => {
  it('aws: off by default; every resource is behind the switch', () => {
    expect(TF).toMatch(/variable "enable_alerts" \{\n\s+type\s+= bool\n\s+default\s+= false/);
    const resources = blocks(TF).filter((b) => b.header.startsWith('resource '));
    expect(resources.length).toBeGreaterThanOrEqual(15); // anti-vacuity
    for (const r of resources) {
      expect(r.body, r.header).toMatch(/^\s+(count\s+= local\.alerts|for_each\s+= (var\.enable_alerts \?|aws_cloudwatch_log_metric_filter\.app_alert))/m);
    }
    expect(TF).toMatch(/^\s+alerts\s+= var\.enable_alerts \? 1 : 0$/m);
  });

  it('aws: msgs, severities, the label-free refusal metric and A1', () => {
    expect(PASS).toContain(`log.error('app_alert', fields)`);
    expect(TF).toMatch(/alert_msg\s+= "app_alert"/);
    expect(TF).toMatch(/heartbeat_msg\s+= "app_alert_heartbeat"/);
    expect(PASS).toContain(`log.info('app_alert_heartbeat',`);
    expect(TF).toMatch(/refused_msg\s+= "tenant_scope_refused"/);
    expect(ALERT_CATALOG.some((s) => s.source.kind === 'log' && s.source.msg === 'tenant_scope_refused')).toBe(true);
    expect(TF).toContain('toset(["page", "ticket"])');
    const refused = blocks(TF).find((b) => b.header.includes('"tenant_scope_refused"'))!;
    expect(refused.body).not.toMatch(/dimensions/);
    expect(TF).toMatch(/dimensions/); // control: the check would see one
    expect(Number(/a1_objective\s+= ([0-9.]+)/.exec(TF)?.[1])).toBe((A1.objective as { value: number }).value);
    expect(TF).toContain('threshold           = 1 - local.a1_objective');
  });

  it('aws: the task gets the token and the delivery only when enabled', () => {
    expect(AWS_MAIN).toContain('var.enable_alerts ? [{ name = "OPENWOP_ALERT_DELIVERY", value = "cloudwatch" }] : []');
    expect(AWS_MAIN).toContain('[for s in aws_secretsmanager_secret.alerts_token : { name = "OPENWOP_ALERTS_TOKEN", valueFrom = s.arn }]');
    expect(AWS_MAIN).toContain('aws_secretsmanager_secret.alerts_token[*].arn');
    expect(ALERT_DELIVERY_FORMS).toContain('cloudwatch');
    expect(TF).toContain('startswith(var.alerts_target_url, "https://")');
  });
});

describe('ADR 1242 P6 — azure alerts.bicep', () => {
  it('azure: off by default, a module of main.bicep', () => {
    expect(AZ_MAIN).toMatch(/param enableAlerts bool = false\n/);
    expect(AZ_MAIN).toContain("module alerts 'alerts.bicep' = if (enableAlerts) {");
    expect(AZ_MAIN).toContain("enableAlerts ? [{ name: 'alerts-token', value: alertsToken }] : []");
    expect(AZ_MAIN).toContain("{ name: 'OPENWOP_ALERT_DELIVERY', value: 'azure-monitor' }");
    expect(AZ_MAIN).toMatch(/@secure\(\)\nparam alertsToken string = ''/);
    expect(ALERT_DELIVERY_FORMS).toContain('azure-monitor');
  });

  it('azure: msgs, severities, a count-only refusal search, and A1 declared not covered', () => {
    expect(BICEP).toContain("var alertMsg = 'app_alert'");
    expect(BICEP).toContain("var heartbeatMsg = 'app_alert_heartbeat'");
    expect(BICEP).toContain("var refusedMsg = 'tenant_scope_refused'");
    expect([...BICEP.matchAll(/\{ sev: '(\w+)', level: (\d) \}/g)].map((m) => m[1])).toEqual(['page', 'ticket']);
    const refusedQuery = /query: '([^\n]*refusedMsg[^\n]*)'/.exec(BICEP)?.[1] ?? '';
    expect(refusedQuery).toMatch(/summarize refused = count\(\) by bin\(TimeGenerated, 1h\)$/);
    expect(refusedQuery).not.toMatch(/j\.path|project/);
    expect(BICEP).toContain('var a1Covered = false');
    expect(read('deploy/azure/README.md')).toContain('**Not covered here: SLO A1 (5xx share).**');
  });
});

describe('ADR 1242 D9 item 7 — every pack README states a D7 form', () => {
  it.each(['aws', 'azure', 'gcp', 'compose', 'fly', 'render'])('%s', (pack) => {
    const lines = read(`deploy/${pack}/README.md`).split('\n').filter((l) => l.startsWith('Alerts: '));
    expect(lines).toHaveLength(1);
    const delivered = /^Alerts: delivered by `[^`]+`, tested `\d{4}-\d{2}-\d{2}`, record `docs\/qualification\/alert-drills\/([^`]+)`$/.exec(lines[0]!);
    expect(delivered !== null || /^Alerts: unobservable on this pack until .+\.$/.test(lines[0]!), lines[0]).toBe(true);
    if (delivered) expect(() => read(`docs/qualification/alert-drills/${delivered[1]}`)).not.toThrow();
  });
});

describe('ADR 1242 P7 — the fly and render notifier, read as text', () => {
  const IMAGE = read('deploy/notifier/Dockerfile');
  const FLY = read('deploy/fly/fly.alerts.toml');
  const RENDER = read('deploy/render/render.alerts.yaml');
  const COMPOSE = read('deploy/compose/docker-compose.alerts.yml');

  it('the image runs the one notifier script on a loop, with its state on /state', () => {
    expect(IMAGE).toMatch(/^COPY scripts\/alert-notify\.mjs \/notify\/alert-notify\.mjs$/m);
    expect(IMAGE).toContain('OPENWOP_ALERT_STATE_FILE=/state/');
    expect(IMAGE).toContain('OPENWOP_ALERT_SILENCES=/state/');
    expect(IMAGE).toContain('node /notify/alert-notify.mjs');
    // The same default interval as the Compose sidecar.
    expect(IMAGE).toContain('NOTIFY_INTERVAL_S=900');
    expect(COMPOSE).toContain('OPENWOP_ALERT_NOTIFY_INTERVAL_S:-900');
  });

  it('fly: a second app built from the image, state on a volume, no public port, no secret in the file', () => {
    expect(FLY).toMatch(/^\s*dockerfile = "deploy\/notifier\/Dockerfile"$/m);
    expect(FLY).toMatch(/\[mounts\][^[]*destination = "\/state"/);
    expect(FLY).toContain('OPENWOP_ALERT_STATE_FILE = "/state/');
    expect(FLY).not.toMatch(/^\s*\[http_service\]/m);
    expect(FLY).not.toMatch(/^\s*OPENWOP_ALERTS_TOKEN\s*=/m);
    expect(FLY).not.toMatch(/^\s*OPENWOP_ALERT_WEBHOOK_URL\s*=/m);
    expect(FLY).not.toMatch(/^app = "openwop-app"$/m);
  });

  it('render: a worker with a disk at /state, secrets unsynced, and not in the main Blueprint', () => {
    expect(RENDER).toMatch(/type: worker/);
    expect(RENDER).not.toMatch(/type: cron/);
    expect(RENDER).toMatch(/dockerfilePath: \.\/deploy\/notifier\/Dockerfile/);
    expect(RENDER).toMatch(/mountPath: \/state/);
    for (const key of ['OPENWOP_ALERTS_URL', 'OPENWOP_ALERTS_TOKEN', 'OPENWOP_ALERT_WEBHOOK_URL']) {
      expect(RENDER, key).toMatch(new RegExp(`key: ${key}\\n\\s+sync: false`));
    }
    expect(read('deploy/render/render.yaml')).not.toContain('alert-notify');
    expect(read('deploy/fly/fly.toml')).not.toContain('alert-notify');
  });

  it('both READMEs name the backend switch, the spend, and the drill', () => {
    for (const pack of ['fly', 'render']) {
      const readme = read(`deploy/${pack}/README.md`);
      expect(readme, pack).toContain('OPENWOP_ALERT_DELIVERY=notifier');
      expect(readme, pack).toContain('costs money');
      expect(readme, pack).toContain('scripts/alert-test.sh');
      expect(ALERT_DELIVERY_FORMS).toContain('notifier');
    }
  });
});
