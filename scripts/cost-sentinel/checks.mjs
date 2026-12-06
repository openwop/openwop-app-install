/** ADR 1234 — the cost sentinel's rules, as pure functions over facts the
 * collector (`collect.mjs`) reads from Google. No I/O here, so every rule is
 * tested with plain objects (`scripts/test-cost-sentinel.mjs`).
 *
 * The incident these exist for (2026-12-04): six TAGGED revisions of one
 * Cloud Run service kept `minScale 1` each, with CPU always allocated, from
 * 2026-05-07 to 2026-12-04. They served zero requests and cost ~$600 a month.
 * A tagged revision is routable, so Cloud Run keeps its own min instances
 * warm even at 0% traffic. Every rule below names a shape that bills while
 * nobody is looking. Each finding is { level: 'fail'|'warn', project, what, fix }. */

/** Rule 1 — a revision with min instances that takes no share of traffic.
 *  `service.traffic` is Cloud Run's status.traffic; `revisions` maps a
 *  revision name to its minScale. A tag routes, so it keeps instances. */
export function idleWarmRevisions(project, service, revisions) {
  const out = [];
  for (const t of service.traffic ?? []) {
    const name = t.revisionName;
    const min = Number(revisions[name]?.minScale ?? 0);
    if (!t.tag || Number(t.percent ?? 0) > 0 || !(min > 0)) continue;
    out.push({
      level: 'fail', project, rule: 'idle-warm-revision',
      what: `${service.name}: tag "${t.tag}" keeps revision ${name} at minScale ${min} with 0% traffic`,
      fix: `gcloud run services update-traffic ${service.name} --project ${project} --region ${service.region} --remove-tags ${t.tag}`,
    });
  }
  return out;
}

/** Rule 2 — a service that bills instance time but serves (almost) nothing.
 *  `instances` = average billable instances over the window; `requests` =
 *  requests in the same window. Allowlisted always-on services are exempt
 *  from this rule only if they actually serve (an allowlisted service that
 *  serves nothing for a week is still reported). */
export function idleBurners(project, usage, { minInstances = 0.5, maxRequests = 10, windowDays = 7 } = {}) {
  const out = [];
  for (const u of usage) {
    if (u.instances >= minInstances && u.requests <= maxRequests) {
      out.push({
        level: 'fail', project, rule: 'idle-burner',
        what: `${u.service}: ${u.instances.toFixed(2)} billable instances on average, ${u.requests} requests in ${windowDays} days`,
        fix: 'find what keeps it warm (tags with minScale, minScale on the serving revision, CPU always allocated); remove it or scale to zero',
      });
    }
  }
  return out;
}

/** Rule 3 — always-on capacity above what the project is expected to run.
 *  `expected` comes from the config's per-project allowlist: { service: vcpu }.
 *  `usage[].vcpu` = average billable vCPU (instances × the revision's CPU). */
export function overCapacity(project, usage, expected = {}, { slack = 0.5 } = {}) {
  const out = [];
  for (const u of usage) {
    const allowed = Number(expected[u.service] ?? 0);
    if (u.vcpu > allowed + slack) {
      out.push({
        level: allowed > 0 ? 'warn' : 'fail', project, rule: 'over-capacity',
        what: `${u.service}: ${u.vcpu.toFixed(2)} vCPU billed on average, allowlist says ${allowed}`,
        fix: allowed > 0 ? 'raise the allowlist if this is intended, or find the extra instances'
          : 'not on the allowlist: add it with its expected vCPU if it should run, otherwise scale it to zero',
      });
    }
  }
  return out;
}

/** Rule 4 — build minutes. Cloud Build bills per machine-minute; a CI lane
 *  moved to the cloud (DeckTalk, Nov 2026: ~$280) shows up here first. */
export function buildMinutes(project, minutesLastDay, { warnAt = 120, failAt = 600 } = {}) {
  if (minutesLastDay >= failAt) return [{ level: 'fail', project, rule: 'build-minutes', what: `${Math.round(minutesLastDay)} Cloud Build minutes in the last 24 h`, fix: 'check `gcloud builds list --region <r>` for gates or renders running in the cloud; ADR 1166 keeps CI on local machines' }];
  if (minutesLastDay >= warnAt) return [{ level: 'warn', project, rule: 'build-minutes', what: `${Math.round(minutesLastDay)} Cloud Build minutes in the last 24 h`, fix: 'expected only for deploys; look for repeated validation builds' }];
  return [];
}

/** Rule 5 — running VMs that are not on the allowlist. */
export function runningVms(project, vms, allowed = []) {
  return vms.filter(v => v.status === 'RUNNING' && !allowed.includes(v.name)).map(v => ({
    level: 'fail', project, rule: 'running-vm',
    what: `VM ${v.name} (${v.machineType}) is RUNNING and not on the allowlist`,
    fix: `gcloud compute instances stop ${v.name} --project ${project} --zone ${v.zone}, or add it to the allowlist`,
  }));
}

/** Rule 6 — Cloud SQL tier drift from the expected tier. */
export function sqlTierDrift(project, instances, expected = {}) {
  const out = [];
  for (const i of instances) {
    const want = expected[i.name];
    if (want === undefined) out.push({ level: 'warn', project, rule: 'sql-unlisted', what: `Cloud SQL ${i.name} (${i.tier}) is not on the allowlist`, fix: 'add it with its expected tier, or delete it if unused' });
    else if (want !== i.tier) out.push({ level: 'warn', project, rule: 'sql-tier-drift', what: `Cloud SQL ${i.name} is ${i.tier}, allowlist says ${want}`, fix: 'update the allowlist if the change was intended' });
  }
  return out;
}

/** Collect a project's findings from its facts. A missing fact (an API the
 *  collector could not read) is itself a warning, never silently "clean". */
export function evaluateProject(p, cfg = {}) {
  const f = [];
  for (const s of p.services ?? []) f.push(...idleWarmRevisions(p.project, s, p.revisions?.[s.name] ?? {}));
  if (p.usage) {
    f.push(...idleBurners(p.project, p.usage, cfg.idle));
    f.push(...overCapacity(p.project, p.usage, cfg.alwaysOn, cfg.capacity));
  }
  if (p.buildMinutes !== undefined) f.push(...buildMinutes(p.project, p.buildMinutes, cfg.builds));
  if (p.vms) f.push(...runningVms(p.project, p.vms, cfg.vms));
  if (p.sql) f.push(...sqlTierDrift(p.project, p.sql, cfg.sql));
  for (const gap of p.unreadable ?? []) f.push({ level: 'warn', project: p.project, rule: 'unreadable', what: `could not read ${gap}`, fix: 'grant the sentinel viewer access, or enable the API' });
  return f;
}

/** One line per finding, fails first; and the exit code (1 on any fail). */
export function report(findings) {
  const order = { fail: 0, warn: 1 };
  const sorted = [...findings].sort((a, b) => order[a.level] - order[b.level] || a.project.localeCompare(b.project));
  const lines = sorted.map(x => `${x.level.toUpperCase()}  ${x.project}  ${x.what}\n      fix: ${x.fix}`);
  const fails = sorted.filter(x => x.level === 'fail').length;
  return { text: lines.length ? lines.join('\n') : 'cost-sentinel: clean', fails, warns: sorted.length - fails, code: fails ? 1 : 0 };
}
