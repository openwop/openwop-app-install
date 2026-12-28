#!/usr/bin/env node
/**
 * The canary's only window onto production health (ADR 1169 F5).
 *
 * One small surface, `revisionStats(revision, startEpochS, endEpochS)`, answers
 * four numbers for ONE Cloud Run revision over ONE interval:
 *
 *   requests   all requests            run.googleapis.com/request_count (sum)
 *   r5xx       5xx responses           ...request_count, response_code_class="5xx"
 *   p95Ms      p95 request latency     the request log, live streams left out;
 *                                      run.googleapis.com/request_latencies if that
 *                                      cannot be read (p95Source says which)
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
 *     Two placeholder keys, `"new"` and `"previous"`, stand for the revisions the
 *     canary watches (its --new-rev and --prev-rev), resolved when it starts. A
 *     drill can then force a verdict on a revision Cloud Run has not named yet
 *     (ADR 1253 P2). A key naming the revision exactly wins over a placeholder.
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
import { readinessVerdict } from './cert-side-readiness.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isEntryModule } from './entry-module.mjs';

const API = 'https://monitoring.googleapis.com/v3';
const LOGGING_API = 'https://logging.googleapis.com/v2/entries:list';

/**
 * Routes that hold a connection open on purpose (SSE). Their "latency"
 * is how long the client stayed, so it says nothing about how fast the host answers.
 *
 * WHY. request_latencies has no path label, so streams cannot be filtered out of it.
 * MEASURED on openwop-app: 2026-12-17 two ~290 s notification streams closed at t+7m
 * and moved the p95 of 130 requests from 434 to 574 ms, over the 500 ms floor, and a
 * healthy release was rolled back. The other direction is worse: a baseline read
 * 270,693 ms the same way, and no real slowdown can exceed 1.5x that.
 *
 * Name routes exactly: a pattern that also matches an ordinary page hides that page's
 * slowdown. `/runs/:id/events/poll` answers at once, and `/events` is an ordinary list
 * on some features. The list is middleware/rateLimit.ts's SSE_STREAM_PATHS plus
 * /host/events; test-healthy-deploys.mjs fails if they drift.
 *
 * KNOWN BLIND SPOT: GET /runs/:id/events also has a JSON mode, chosen by the Accept
 * header, which the request log does not carry. A slowdown of only that mode is not seen.
 */
const STREAM_PATHS = [
  /^\/host\/openwop-app\/notifications\/stream$/,
  /^\/host\/openwop-app\/kanban\/boards\/[^/]+\/events$/,
  /^\/runs\/[^/]+\/events$/,
  /^\/host\/openwop-app\/channels\/[^/]+\/stream$/,
  /^\/host\/openwop-app\/channels\/[^/]+\/presence$/,
  /^\/host\/openwop-app\/voice\/realtime\/messages\/stream$/,
  /^\/host\/openwop-app\/present\/[^/]+\/events$/,
  /^\/host\/events$/,
];
/** No ordinary request lasts this long (the host's request timeout is 30 s), so a p95
 *  above it, read from the metric, is a stream's and not a baseline for anything. */
const STREAM_ONLY_MS = 30_000;
/** Cloud Run ends any request at 60 minutes; a log entry's timestamp is its START. */
const MAX_REQUEST_S = 3600;
export function isStreamRequest(httpRequest) {
  if (Number(httpRequest?.status) === 101) return true; // a WebSocket upgrade
  let path;
  if (httpRequest?.requestMethod !== 'GET') return false;
  try { path = new URL(httpRequest?.requestUrl ?? '', 'http://x').pathname.replace(/^\/api(?=\/)/, ''); } catch { return false; }
  return STREAM_PATHS.some((re) => re.test(path));
}

/**
 * A readiness probe that answered 503 (#6813). `/api/readiness` answers 503 while the
 * host is `degraded` but serving, and the deploy's own verify step probes it. On a
 * quiet host those probes were most of the canary's traffic: a84fc6ef was rolled back
 * on 2 of 33 requests, both of them this.
 *
 * A 503 there is NOT always harmless: the same route answers 503 for a failed storage
 * probe or missing session config (routes/health.ts). So `revisionStats` only COUNTS
 * these probes (`readinessProbes`); they are left out of a verdict only by
 * `withoutBenignReadiness`, which the canary calls only while every reading of the
 * host's own readiness in this watch has been harmless and one named the accepted
 * cause, a managed provider with no key (`readReadiness`). Only a GET that answered
 * exactly 503 counts.
 */
export function isReadinessProbe503(httpRequest) {
  if (httpRequest?.requestMethod !== 'GET' || Number(httpRequest?.status) !== 503) return false;
  try { return new URL(httpRequest?.requestUrl ?? '', 'http://x').pathname.replace(/^\/api(?=\/)/, '') === '/readiness'; } catch { return false; }
}

/**
 * How many of a window's 5xx and ERROR log entries the readiness probes can account for.
 * The request log can be AHEAD of the metric (it is not only ever behind), so the probes
 * may claim only what the metric counted beyond the OTHER 5xx the same log shows: a real
 * 5xx is never the one left out.
 */
export function readinessProbeShare(entries, { r5xx, requestLogErrors }) {
  let probes = 0; let other5xx = 0;
  for (const e of entries) {
    const h = e?.httpRequest;
    if (isReadinessProbe503(h)) probes++;
    else if (Number(h?.status) >= 500) other5xx++;
  }
  const share = Math.max(0, Math.min(probes, r5xx - other5xx));
  return { r5xx: share, errorLogs: Math.max(0, Math.min(share, requestLogErrors - other5xx)) };
}

/** `stats` with its readiness probes left out. Call it only for a benign 503 (see above). */
export function withoutBenignReadiness(stats) {
  const p = stats?.readinessProbes;
  if (!p || !(p.r5xx > 0)) return stats;
  return { ...stats, requests: stats.requests - p.r5xx, r5xx: stats.r5xx - p.r5xx, errorLogs: Math.max(0, stats.errorLogs - p.errorLogs), readiness503: p.r5xx };
}

/**
 * What the host's own readiness says right now, for the revision under judgement:
 *   'ready'   200;
 *   'keyless' 503 for the one accepted reason, a managed provider with no key, with the
 *             config and storage checks passing (the certify side copy's verdict);
 *   'bad'     anything else: another cause, another commit, or a host that did not
 *             answer in three tries.
 */
export async function readReadiness({ base, sha, fetchImpl = fetch, retryMs = 1000 }) {
  if (!base) return 'bad';
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, retryMs));
    try {
      const res = await fetchImpl(`${String(base).replace(/\/$/, '')}/api/readiness?cb=${Date.now()}`, { signal: AbortSignal.timeout(15_000) });
      const body = await res.json();
      const commit = String(body?.build?.commit ?? '');
      if (commit.length < 7 || !(sha.startsWith(commit) || commit.startsWith(sha))) return 'bad';
      if (res.status === 200) return 'ready';
      const v = readinessVerdict(res.status, body);
      return v.ready && v.managedKeyless.length > 0 ? 'keyless' : 'bad';
    } catch { /* no answer, or not JSON: try again */ }
  }
  return 'bad';
}

/** Nearest-rank p95 in ms of the non-stream requests, and how many there were. */
export function p95OfRequests(entries) {
  const ms = [];
  let streams = 0;
  for (const e of entries) {
    const h = e?.httpRequest;
    if (!h) continue;
    if (isStreamRequest(h)) { streams++; continue; }
    const s = Number(String(h.latency ?? '').replace(/s$/, ''));
    if (h.latency && Number.isFinite(s)) ms.push(s * 1000);
  }
  ms.sort((a, b) => a - b);
  return { p95Ms: ms.length ? ms[Math.ceil(ms.length * 0.95) - 1] : null, samples: ms.length, streams };
}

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
  // p95 needs more evidence than the 5xx check. At 20 requests it is the slowest
  // one or two, and a new revision's first minute is warm-up: on 2026-12-25 a
  // revision was rolled back at t+2m on under 30 requests, p95 511 ms (ADR 1253 P2).
  p95MinRequests: 100,
  p95MinMinutes: 5,
  // Most windows here never see 100 requests (5 of 7 healthy ones that day), so a
  // SEVERE p95 is still judged from minRequests. Warm-up pages measured under 0.9 s.
  p95SevereMs: 2000,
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
    p95MinRequests: num('OPENWOP_CANARY_P95_MIN_REQUESTS', t.p95MinRequests),
    p95MinMinutes: num('OPENWOP_CANARY_P95_MIN_MINUTES', t.p95MinMinutes),
    p95SevereMs: num('OPENWOP_CANARY_P95_SEVERE_MS', t.p95SevereMs),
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
  let base = baseline ?? null;
  if (base?.p95Source === 'metric-with-streams' && Number(base.p95Ms) > STREAM_ONLY_MS) {
    notes.push(`the baseline p95 (${Math.round(Number(base.p95Ms))} ms) is live streams, not pages: p95 judged against the floor only`);
    base = { ...base, p95Ms: null };
  }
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
    notes.push(`low traffic (${req} requests < ${t.minRequests}): 5xx judged on a count`);
    if (r5 >= t.r5xxAbsCount) breaches.push(`${r5} 5xx responses in ${req} requests (≥ ${t.r5xxAbsCount} at low traffic)`);
  }

  // error logs, per minute
  const perMin = (n, m) => (m > 0 ? (Number(n) || 0) / m : 0);
  const errRate = perMin(canary.errorLogs, canaryMin);
  const baseErr = base ? perMin(base.errorLogs, baselineMin) : 0;
  const errLimit = Math.max(t.errLogRatio * baseErr, t.errLogFloorPerMin);
  if (errRate > errLimit) breaches.push(`error logs ${errRate.toFixed(2)}/min > limit ${errLimit.toFixed(2)}/min (baseline ${baseErr.toFixed(2)}/min)`);

  // p95, only with enough traffic and time to have one
  const p95Samples = canary.p95Samples ?? req;
  if (canaryMin < t.p95MinMinutes) notes.push(`only ${canaryMin.toFixed(1)} min since the shift (< ${t.p95MinMinutes}): p95 not judged yet`);
  else if (p95Samples < t.minRequests) notes.push(`only ${p95Samples} requests were not live streams (< ${t.minRequests}): p95 not judged`);
  else if (canary.p95Ms != null) {
    const p95 = Number(canary.p95Ms);
    const baseP95 = base && base.p95Ms != null ? Number(base.p95Ms) : null;
    const over = baseP95 != null ? p95 > t.p95Ratio * baseP95 : true;
    if (over && p95 > t.p95FloorMs && p95Samples < t.p95MinRequests && p95 <= t.p95SevereMs) {
      notes.push(`WARN slow, not a breach: p95 ${Math.round(p95)} ms on only ${p95Samples} requests (< ${t.p95MinRequests} breaches only above ${t.p95SevereMs} ms)`);
    } else if (over && p95 > t.p95FloorMs) {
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
  // The request log, complete or not at all: a partial read would be a biased p95.
  // The metric counts a request when it ENDS and the log stamps its START, so read from
  // an hour earlier and keep what ended inside the window.
  async function requestLog(revision, startS, endS, maxPages = 10) {
    const entries = [];
    let pageToken;
    for (let page = 0; page < maxPages; page++) {
      const res = await fetchImpl(LOGGING_API, {
        method: 'POST',
        headers: { authorization: `Bearer ${getToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceNames: [`projects/${project}`],
          filter: `${rev(revision)} AND logName="projects/${project}/logs/run.googleapis.com%2Frequests" AND timestamp>="${iso(startS - MAX_REQUEST_S)}" AND timestamp<"${iso(endS)}"`,
          pageSize: 1000,
          ...(pageToken ? { pageToken } : {}),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`entries.list ${res.status}`);
      const body = await res.json();
      for (const e of body.entries ?? []) {
        const endedS = Date.parse(e.timestamp) / 1000 + (Number.parseFloat(e.httpRequest?.latency) || 0);
        if (endedS >= startS && endedS < endS) entries.push(e);
      }
      pageToken = body.nextPageToken;
      if (!pageToken) return entries;
    }
    throw new Error(`more than ${maxPages * 1000} requests`);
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
      let p95 = null;
      let logEntries = null;
      if (requests > 0) {
        try {
          const entries = await requestLog(revision, startS, endS);
          const log = p95OfRequests(entries);
          // Ingestion lags: a log that holds far fewer requests than the metric counted
          // is not the whole window yet, so it must not be the one that judges.
          if (log.samples + log.streams >= requests * 0.9) {
            p95 = { p95Ms: log.p95Ms, p95Samples: log.samples, streams: log.streams, p95Source: 'request-log' };
            logEntries = entries;
          }
        } catch { /* no logging.viewer, too many requests, or an outage: the metric below judges */ }
      }
      if (!p95) {
        const lat = await series(`metric.type="run.googleapis.com/request_latencies" AND ${rev(revision)}`, startS, endS, {
          'aggregation.perSeriesAligner': 'ALIGN_DELTA',
          'aggregation.crossSeriesReducer': 'REDUCE_PERCENTILE_95',
        });
        const latPoints = lat.flatMap((s) => s.points ?? []).map(pointValue).filter((x) => Number.isFinite(x));
        const p95Ms = latPoints.length ? Math.max(...latPoints) : null;
        p95 = { p95Ms, p95Source: 'metric-with-streams' };
      }
      const logs = await series(`metric.type="logging.googleapis.com/log_entry_count" AND metric.labels.severity=one_of("ERROR","CRITICAL","ALERT","EMERGENCY") AND ${rev(revision)}`, startS, endS, {
        'aggregation.perSeriesAligner': 'ALIGN_DELTA',
        'aggregation.crossSeriesReducer': 'REDUCE_SUM',
        'aggregation.groupByFields': 'metric.labels.log',
      });
      const sum = (ss) => ss.flatMap((s) => s.points ?? []).reduce((a, p) => a + pointValue(p), 0);
      const errorLogs = sum(logs);
      // #6813 — Cloud Run writes a 5xx request as an ERROR entry in its request log, so
      // only that log's own ERROR count can be a probe's.
      const requestLogErrors = sum(logs.filter((s) => s.metric?.labels?.log === 'run.googleapis.com/requests'));
      const probes = logEntries ? readinessProbeShare(logEntries, { r5xx, requestLogErrors }) : null;
      return { requests, r5xx, errorLogs, ...p95, ...(probes && probes.r5xx > 0 ? { readinessProbes: probes } : {}) };
    },
  };
}

// ── the fake client ──────────────────────────────────────────────────────────
export function createFakeMonitoringClient(data, { newRev, prevRev } = {}) {
  const placeholder = (revision) => (revision && revision === newRev ? data?.new : revision && revision === prevRev ? data?.previous : undefined);
  return {
    kind: 'fake',
    async revisionStats(revision) {
      const d = data?.[revision] ?? placeholder(revision);
      if (d === undefined) return null; // no data for that revision: an empty baseline
      if (d && typeof d === 'object' && d.error) throw new Error(String(d.error));
      return { requests: Number(d.requests) || 0, r5xx: Number(d.r5xx) || 0, p95Ms: d.p95Ms ?? null, errorLogs: Number(d.errorLogs) || 0, ...(d.readinessProbes ? { readinessProbes: d.readinessProbes } : {}) };
    },
  };
}

export function monitoringClientFromEnv(env = process.env, revisions = {}) {
  if (env.OPENWOP_CANARY_FAKE_METRICS) {
    return createFakeMonitoringClient(JSON.parse(readFileSync(env.OPENWOP_CANARY_FAKE_METRICS, 'utf8')), revisions);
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
