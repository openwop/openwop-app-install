// Platform alerts for the azure deploy pack (ADR 1242 D6, P6). A module of
// main.bicep, deployed only when `enableAlerts` is true (default false).
//
// What it creates:
//   - the pass driver: a scheduled Container Apps job every 15 minutes that
//     POSTs <backend>/host/openwop-app/data-health/alerts/evaluate with the
//     alerts token (those routes ship with the `operator-console` grouping,
//     ADR 1241 U8: a distribution without it has no alerts endpoint);
//   - an action group with one email receiver;
//   - scheduled-query alert rules on the Log Analytics workspace: page lines,
//     ticket lines, and the evaluator heartbeat missing for 45 minutes;
//   - a saved search counting tenant_scope_refused lines, count only: the
//     line's `path` can carry ids, so nothing else is projected.
//
// NOT covered on this pack: SLO A1 (5xx share). Container Apps does not log
// requests by status, and its built-in metric alerts cannot divide two series.
// The README says so.
//
// Spend: scheduled-query rules are billed per rule per month, and the job's
// executions bill as Container Apps usage. This pack NEEDS SPEND (ADR 1242 D6).
// Not validated by `az bicep build` in CI: run it, then `what-if`, first.

param namePrefix string
param location string
param workspaceId string
param environmentId string
param appName string
param backendUrl string
param alertEmail string
@secure()
param alertsToken string

// ADR 1242 D9 item 7 — the parity test reads these as text.
var alertMsg = 'app_alert'
var heartbeatMsg = 'app_alert_heartbeat'
var refusedMsg = 'tenant_scope_refused'
var a1Covered = false

var lines = 'ContainerAppConsoleLogs_CL | where ContainerAppName_s == \'${appName}\' | extend j = parse_json(Log_s)'

// ── the pass driver ───────────────────────────────────────────────────────────
resource passJob 'Microsoft.App/jobs@2024-03-01' = {
  name: '${namePrefix}-alerts-pass'
  location: location
  properties: {
    environmentId: environmentId
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: { cronExpression: '*/15 * * * *', parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: 120
      replicaRetryLimit: 0
      secrets: [ { name: 'alerts-token', value: alertsToken } ]
    }
    template: {
      containers: [
        {
          name: 'evaluate'
          image: 'curlimages/curl:8.10.1'
          resources: { cpu: json('0.25'), memory: '0.5Gi' }
          env: [
            { name: 'ALERTS_TOKEN', secretRef: 'alerts-token' }
            { name: 'EVALUATE_URL', value: '${backendUrl}/host/openwop-app/data-health/alerts/evaluate' }
          ]
          command: [ 'sh', '-c', 'curl -fsS -o /dev/null -X POST -H "Authorization: Bearer $ALERTS_TOKEN" -H "OpenWOP-Version: 2" -H "content-type: application/json" -d "{}" "$EVALUATE_URL"' ]
        }
      ]
    }
  }
}

// ── delivery ──────────────────────────────────────────────────────────────────
resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: '${namePrefix}-data-alerts'
  location: 'global'
  properties: {
    groupShortName: 'owpalerts'
    enabled: true
    emailReceivers: [ { name: 'operator', emailAddress: alertEmail, useCommonAlertSchema: true } ]
  }
}

// ── rules ─────────────────────────────────────────────────────────────────────
resource severityRules 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = [for s in [
  { sev: 'page', level: 0 }
  { sev: 'ticket', level: 2 }
]: {
  name: '${namePrefix}-data-alert-${s.sev}'
  location: location
  properties: {
    displayName: 'openwop data alert ${s.sev}'
    description: 'A Data Health signal at severity ${s.sev} is firing. The app_alert line names it; see docs/runbooks/data-alerts.md.'
    severity: s.level
    enabled: true
    scopes: [ workspaceId ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      allOf: [
        {
          query: '${lines} | where tostring(j.msg) == \'${alertMsg}\' and tostring(j.state) != \'resolved\' and tostring(j.alertSeverity) == \'${s.sev}\' | summarize n = count() by signal = tostring(j.signal)'
          timeAggregation: 'Total'
          metricMeasureColumn: 'n'
          dimensions: [ { name: 'signal', operator: 'Include', values: [ '*' ] } ]
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    autoMitigate: true
    actions: { actionGroups: [ actionGroup.id ] }
  }
}]

resource evaluatorSilent 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = {
  name: '${namePrefix}-data-evaluator-silent'
  location: location
  properties: {
    displayName: 'openwop data evaluator silent'
    description: 'No evaluator heartbeat for 45 minutes: the alert pass is not running, so no other data alert can fire. See "data evaluator silent" in docs/runbooks/data-alerts.md.'
    severity: 0
    enabled: true
    scopes: [ workspaceId ]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT45M'
    criteria: {
      allOf: [
        {
          query: '${lines} | where tostring(j.msg) == \'${heartbeatMsg}\''
          timeAggregation: 'Count'
          operator: 'LessThan'
          threshold: 1
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    autoMitigate: true
    actions: { actionGroups: [ actionGroup.id ] }
  }
}

// Count only: never project the line's fields (its path can carry ids).
resource refusedSearch 'Microsoft.OperationalInsights/workspaces/savedSearches@2020-08-01' = {
  name: '${last(split(workspaceId, '/'))}/${namePrefix}-tenant-scope-refused'
  properties: {
    category: 'openwop'
    displayName: 'openwop tenant_scope_refused (count)'
    query: '${lines} | where tostring(j.msg) == \'${refusedMsg}\' | summarize refused = count() by bin(TimeGenerated, 1h)'
  }
}

output a1Covered bool = a1Covered
