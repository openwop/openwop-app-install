#!/usr/bin/env node
/**
 * The canary's only window onto production health (ADR 1169 F5).
 *
 * One small surface, `revisionStats(revision, startEpochS, endEpochS)`, answers
 * four numbers for ONE Cloud Run revision over ONE interval:
 *
 *   requests   all requests            run.googleapis.com/request_count (sum)
 *   r5xx       5xx responses           ...request_count, response_code_class="5xx"
 *   p95Ms      p95 request latency     run.googleapis.com/request_latencies
 *   errorLogs  ERROR+ log entries      logging.googleapis.com/log_entry_count
 *
 * Two implementations behind it, chosen by `monitoringClientFromEnv`:
 *
 *   - the REAL one calls the Cloud Monitoring v3 timeSeries.list REST API with a
 *     token from `gcloud auth print-access-token` (the deploy identity), so it
 *     needs no client library and no new dependency;
 *   - the FAKE one (`OPENWOP_CANARY_FAKE_METRICS=<file.json>`) answers from a JSON
 *     file, `{"<revision>": {requests, r5xx, p95Ms, errorLogs}}`, or `{"<revision>":
 *     {"error": "…"}}` to simulate an unreadable read. Tests use only this.
 *
 * The decision itself (`judgeCanary`) is a pure function of two such stat
 * objects and the thresholds, so it is tested without either client.
 *
 * VERIFIED LIVE on openwop-dev 2026-12-01 (DEPLOY.md, ADR 1169 "Verified live"):
 * ALIGN_DELTA + REDUCE_PERCENTILE_95 returns a doubleValue p95 per revision, and
 * log_entry_count carries `revision_name` (resource) and `severity` (metric). The
 * ERROR count only sees app errors because the backend logger writes `severity`;
 * Cloud Logging ignores `level`, and before that fix every app line was DEFAULT.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isEntryModule } from './entry-module.mjs';

const API = 'https://monitoring.googleapis.com/v3';

/** Defaults for the thresholds. Every one is overridable from the environment. */
export const DEFAULT_THRESHOLDS = Object.freeze({
  // A breach is a 5xx rate above max(ratio × baseline, floor).
  r5xxRatio: 2,
  r5xxFloor: 0.01,          // 1% of requests
  // Below this many requests a rate is noise: the 5xx check falls back to a count.
  minRequests: 20,
  r5xxAbsCount: 5,          // ...and that count breaches at 5 or more
  // Error logs per minute above max(ratio × baseline, floor).
  errLogRatio: 2,
  errLogFloorPerMin: 1,
  // p95 above ratio × baseline AND above the floor (a 40 ms baseline doubling to
  // 80 ms is not an incident).
  p95Ratio: 1.5,
  p95FloorMs: 500,
});

export function thresholdsFromEnv(env = process.env) {
  const num = (k, d) => { const v = Number(env[k]); return env[k] !== undefined && env[k] !== '' && Number.isFinite(v) ? v : d; };
  const t = DEFAULT_THRESHOLDS;
  return {
    r5xxRatio: num('OPENWOP_CANARY_5XX_RATIO', t.r5xxRatio),
    r5xxFloor: num('OPENWOP_CANARY_5XX_FLOOR', t.r5xxFloor),
    minRequests: num('OPENWOP_CANARY_MIN_REQUESTS', t.minRequests),
    r5xxAbsCount: num('OPENWOP_CANARY_5XX_ABS', t.r5xxAbsCount),
    errLogRatio: num('OPENWOP_CANARY_ERRLOG_RATIO', t.errLogRatio),
    errLogFloorPerMin: num('OPENWOP_CANARY_ERRLOG_FLOOR_PER_MIN', t.errLogFloorPerMin),
    p95Ratio: num('OPENWOP_CANARY_P95_RATIO', t.p95Ratio),
    p95FloorMs: num('OPENWOP_CANARY_P95_FLOOR_MS', t.p95FloorMs),
  };
}

/**
 * Judge a canary. `baseline` is the previous revision over the window before
 * the shift, `canary` the new revision since the shift; minutes are each
 * interval's length. Returns { healthy, breaches: string[], notes: string[] }.
 * A missing baseline (null) judges against the absolute floors alone and says so.
 */
export function judgeCanary({ baseline, canary, baselineMin, canaryMin, thresholds = DEFAULT_THRESHOLDS }) {
  const t = thresholds;
  const breaches = [];
  const notes = [];
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  if (!canary) return { healthy: false, breaches: ['the new revision\'s metrics could not be read'], notes };
  const base = baseline ?? null;
  if (!base) notes.push('no baseline for the previous revision: judged against the absolute floors only');

  // 5xx
  const req = Number(canary.requests) || 0;
  const r5 = Number(canary.r5xx) || 0;
  if (req >= t.minRequests) {
    const rate = r5 / req;
    const baseRate = base && Number(base.requests) > 0 ? Number(base.r5xx) / Number(base.requests) : 0;
    const limit = Math.max(t.r5xxRatio * baseRate, t.r5xxFloor);
    if (rate > limit) breaches.push(`5xx rate ${pct(rate)} (${r5}/${req}) > limit ${pct(limit)} (baseline ${pct(baseRate)})`);
  } else {
    notes.push(`low traffic (${req} requests < ${t.minRequests}): 5xx judged on a count, p95 not judged`);
    if (r5 >= t.r5xxAbsCount) breaches.push(`${r5} 5xx responses in ${req} requests (≥ ${t.r5xxAbsCount} at low traffic)`);
  }

  // error logs, per minute
  const perMin = (n, m) => (m > 0 ? (Number(n) || 0) / m : 0);
  const errRate = perMin(canary.errorLogs, canaryMin);
  const baseErr = base ? perMin(base.errorLogs, baselineMin) : 0;
  const errLimit = Math.max(t.errLogRatio * baseErr, t.errLogFloorPerMin);
  if (errRate > errLimit) breaches.push(`error logs ${errRate.toFixed(2)}/min > limit ${errLimit.toFixed(2)}/min (baseline ${baseErr.toFixed(2)}/min)`);

  // p95, only with enough traffic to have one
  if (req >= t.minRequests && canary.p95Ms != null) {
    const p95 = Number(canary.p95Ms);
    const baseP95 = base && base.p95Ms != null ? Number(base.p95Ms) : null;
    const over = baseP95 != null ? p95 > t.p95Ratio * baseP95 : true;
    if (over && p95 > t.p95FloorMs) {
      breaches.push(`p95 ${Math.round(p95)} ms > ${baseP95 != null ? `${t.p95Ratio}× baseline ${Math.round(baseP95)} ms` : 'no baseline'} and > floor ${t.p95FloorMs} ms`);
    }
  }
  return { healthy: breaches.length === 0, breaches, notes };
}

// ── the real client ──────────────────────────────────────────────────────────
function iso(epochS) { return new Date(epochS * 1000).toISOString(); }

function pointValue(p) {
  const v = p?.value ?? {};
  if (v.int64Value !== undefined) return Number(v.int64Value);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  return 0;
}

export function createMonitoringClient({ project, service, account, fetchImpl = globalThis.fetch, token } = {}) {
  if (!project || !service) throw new Error('cloud-monitoring: project and service are required');
  const getToken = token ?? (() => {
    const r = spawnSync('gcloud', ['auth', 'print-access-token', ...(account ? ['--account', account] : [])], { encoding: 'utf8', timeout: 20_000 });
    if (r.status !== 0) throw new Error(`gcloud auth print-access-token failed: ${(r.stderr || '').trim().split('\n')[0]}`);
    return r.stdout.trim();
  });
  async function series(filter, startS, endS, aggregation) {
    const q = new URLSearchParams({
      filter,
      'interval.startTime': iso(startS),
      'interval.endTime': iso(endS),
      'aggregation.alignmentPeriod': `${Math.max(60, Math.round(endS - startS))}s`,
      ...aggregation,
    });
    const res = await fetchImpl(`${API}/projects/${encodeURIComponent(project)}/timeSeries?${q}`, {
      headers: { authorization: `Bearer ${getToken()}` },
    });
    if (!res.ok) throw new Error(`timeSeries.list ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).timeSeries ?? [];
  }
  const rev = (r) => `resource.type="cloud_run_revision" AND resource.labels.service_name="${service}" AND resource.labels.revision_name="${r}"`;
  return {
    kind: 'cloud-monitoring',
    async revisionStats(revision, startS, endS) {
      const counts = await series(`metric.type="run.googleapis.com/request_count" AND ${rev(revision)}`, startS, endS, {
        'aggregation.perSeriesAligner': 'ALIGN_DELTA',
        'aggregation.crossSeriesReducer': 'REDUCE_SUM',
        'aggregation.groupByFields': 'metric.labels.response_code_class',
      });
      let requests = 0; let r5xx = 0;
      for (const s of counts) {
        const n = (s.points ?? []).reduce((a, p) => a + pointValue(p), 0);
        requests += n;
        if (s.metric?.labels?.response_code_class === '5xx') r5xx += n;
      }
      const lat = await series(`metric.type="run.googleapis.com/request_latencies" AND ${rev(revision)}`, startS, endS, {
        'aggregation.perSeriesAligner': 'ALIGN_DELTA',
        'aggregation.crossSeriesReducer': 'REDUCE_PERCENTILE_95',
      });
      const latPoints = lat.flatMap((s) => s.points ?? []).map(pointValue).filter((x) => Number.isFinite(x));
      const p95Ms = latPoints.length ? Math.max(...latPoints) : null;
      const logs = await series(`metric.type="logging.googleapis.com/log_entry_count" AND metric.labels.severity=one_of("ERROR","CRITICAL","ALERT","EMERGENCY") AND ${rev(revision)}`, startS, endS, {
        'aggregation.perSeriesAligner': 'ALIGN_DELTA',
        'aggregation.crossSeriesReducer': 'REDUCE_SUM',
      });
      const errorLogs = logs.flatMap((s) => s.points ?? []).reduce((a, p) => a + pointValue(p), 0);
      return { requests, r5xx, p95Ms, errorLogs };
    },
  };
}

// ── the fake client ──────────────────────────────────────────────────────────
export function createFakeMonitoringClient(data) {
  return {
    kind: 'fake',
    async revisionStats(revision) {
      const d = data?.[revision];
      if (d === undefined) return null; // no data for that revision: an empty baseline
      if (d && typeof d === 'object' && d.error) throw new Error(String(d.error));
      return { requests: Number(d.requests) || 0, r5xx: Number(d.r5xx) || 0, p95Ms: d.p95Ms ?? null, errorLogs: Number(d.errorLogs) || 0 };
    },
  };
}

export function monitoringClientFromEnv(env = process.env) {
  if (env.OPENWOP_CANARY_FAKE_METRICS) {
    return createFakeMonitoringClient(JSON.parse(readFileSync(env.OPENWOP_CANARY_FAKE_METRICS, 'utf8')));
  }
  return createMonitoringClient({ project: env.OPENWOP_DEPLOY_PROJECT, service: env.OPENWOP_DEPLOY_SERVICE, account: env.OPENWOP_DEPLOY_ACCOUNT });
}

// `node cloud-monitoring.mjs stats <revision> <startEpochS> <endEpochS>` — a manual
// read for checking the assumptions above against a real project. Read-only.
if (isEntryModule(import.meta.url)) {
  const [cmd, revision, a, b] = process.argv.slice(2);
  if (cmd !== 'stats' || !revision) {
    console.error('usage: cloud-monitoring.mjs stats <revision> <startEpochS> <endEpochS>   (read-only)');
    process.exit(2);
  }
  const end = Number(b) || Math.floor(Date.now() / 1000);
  const start = Number(a) || end - 900;
  monitoringClientFromEnv().revisionStats(revision, start, end)
    .then((s) => console.log(JSON.stringify(s)))
    .catch((e) => { console.error(`cloud-monitoring: ${e.message}`); process.exit(1); });
}
