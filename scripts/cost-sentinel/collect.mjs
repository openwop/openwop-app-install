/** ADR 1234 — read the facts `checks.mjs` judges, per project, over REST.
 * No client library: a bearer token (gcloud locally, the metadata server in
 * the cloud) and fetch. Every read that fails is recorded in `unreadable`,
 * so a 403 shows up as a warning instead of a false "clean". */

const DAY = 86_400_000;

async function getJson(fetch, token, url) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

async function pages(fetch, token, url, key) {
  const out = []; let next = '';
  for (let i = 0; i < 50; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const j = await getJson(fetch, token, next ? `${url}${sep}pageToken=${encodeURIComponent(next)}` : url);
    out.push(...(j[key] ?? []));
    next = j.nextPageToken; if (!next) break;
  }
  return out;
}

const cpuOf = v => { const s = String(v ?? '1'); return s.endsWith('m') ? Number(s.slice(0, -1)) / 1000 : Number(s) || 1; };

/** Sum a Monitoring metric over a window, grouped by Cloud Run service. */
async function metricByService(fetch, token, project, metric, startMs, endMs, reducer = 'ALIGN_SUM') {
  const secs = Math.round((endMs - startMs) / 1000);
  const q = new URLSearchParams({
    filter: `metric.type="run.googleapis.com/${metric}"`,
    'interval.startTime': new Date(startMs).toISOString(), 'interval.endTime': new Date(endMs).toISOString(),
    'aggregation.alignmentPeriod': `${secs}s`, 'aggregation.perSeriesAligner': reducer,
    'aggregation.crossSeriesReducer': 'REDUCE_SUM', 'aggregation.groupByFields': 'resource.labels.service_name',
  });
  const series = await pages(fetch, token, `https://monitoring.googleapis.com/v3/projects/${project}/timeSeries?${q}`, 'timeSeries');
  const out = {};
  for (const s of series) {
    const name = s.resource?.labels?.service_name; if (!name) continue;
    out[name] = (out[name] ?? 0) + s.points.reduce((n, p) => n + Number(p.value.doubleValue ?? p.value.int64Value ?? 0), 0);
  }
  return out;
}

export async function collectProject(project, { token, fetch = globalThis.fetch, now = Date.now(), windowDays = 7, buildRegions = ['global', 'us-central1', 'us-east1', 'us-east4'], skip = [] }) {
  const p = { project, services: [], revisions: {}, unreadable: [] };
  const cpu = {};
  // Cloud Run services, their traffic, and each referenced revision's minScale.
  // `skip: ["run"]` in the config: the project has no Cloud Run API enabled.
  if (!skip.includes('run')) try {
    const svcs = await pages(fetch, token, `https://run.googleapis.com/v2/projects/${project}/locations/-/services`, 'services');
    for (const s of svcs) {
      const name = s.name.split('/').pop(); const region = s.name.split('/')[3];
      cpu[name] = cpuOf(s.template?.containers?.[0]?.resources?.limits?.cpu);
      const traffic = (s.trafficStatuses ?? []).map(t => ({ revisionName: t.revision || s.latestReadyRevision?.split('/').pop(), tag: t.tag || undefined, percent: t.percent ?? 0 }));
      p.services.push({ name, region, traffic });
      const revs = {};
      for (const t of traffic) {
        if (!t.tag || !t.revisionName || t.percent > 0) continue;
        try {
          const r = await getJson(fetch, token, `https://run.googleapis.com/v2/projects/${project}/locations/${region}/services/${name}/revisions/${t.revisionName}`);
          revs[t.revisionName] = { minScale: Number(r.scaling?.minInstanceCount ?? 0) };
        } catch (e) { p.unreadable.push(`revision ${t.revisionName} (${e.message})`); }
      }
      p.revisions[name] = revs;
    }
  } catch (e) { p.unreadable.push(`cloud run services (${e.message})`); }
  // Billable instance time and requests over the window.
  if (!skip.includes('run')) try {
    const start = now - windowDays * DAY;
    const inst = await metricByService(fetch, token, project, 'container/billable_instance_time', start, now);
    const reqs = await metricByService(fetch, token, project, 'request_count', start, now);
    const secs = windowDays * 86400;
    p.usage = Object.keys(inst).map(service => {
      const instances = inst[service] / secs;
      return { service, instances, vcpu: instances * (cpu[service] ?? 1), requests: Math.round(reqs[service] ?? 0) };
    });
  } catch (e) { p.unreadable.push(`cloud run metrics (${e.message})`); }
  // Cloud Build minutes in the last 24 h, across the regions builds run in.
  let minutes = 0; let readAny = false;
  for (const r of buildRegions) {
    try {
      const filter = encodeURIComponent(`create_time>"${new Date(now - DAY).toISOString()}"`);
      const builds = await pages(fetch, token, `https://cloudbuild.googleapis.com/v1/projects/${project}/locations/${r}/builds?pageSize=500&filter=${filter}`, 'builds');
      readAny = true;
      for (const b of builds) {
        const s = Date.parse(b.startTime ?? ''); const e = Date.parse(b.finishTime ?? '') || now;
        if (Number.isFinite(s)) minutes += Math.max(0, (e - s) / 60000);
      }
    } catch (e) { if (!e.message.startsWith('403') && !e.message.startsWith('404')) p.unreadable.push(`cloud build ${r} (${e.message})`); }
  }
  if (readAny) p.buildMinutes = minutes;
  // VMs (aggregated across zones). A project without the Compute API is fine.
  try {
    const agg = await getJson(fetch, token, `https://compute.googleapis.com/compute/v1/projects/${project}/aggregated/instances`);
    p.vms = Object.values(agg.items ?? {}).flatMap(z => (z.instances ?? []).map(i => ({ name: i.name, status: i.status, machineType: i.machineType.split('/').pop(), zone: i.zone.split('/').pop() })));
  } catch (e) { if (!e.message.startsWith('403')) p.unreadable.push(`compute (${e.message})`); }
  // Cloud SQL instances and tiers.
  try {
    const j = await getJson(fetch, token, `https://sqladmin.googleapis.com/v1/projects/${project}/instances`);
    p.sql = (j.items ?? []).map(i => ({ name: i.name, tier: i.settings?.tier }));
  } catch (e) { if (!e.message.startsWith('403')) p.unreadable.push(`cloud sql (${e.message})`); }
  return p;
}
