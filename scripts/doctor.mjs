#!/usr/bin/env node
/**
 * doctor — print this install's Data Health report from the command line.
 *
 *   node scripts/doctor.mjs --url https://your-app.example --token <superadmin bearer>
 *   node scripts/doctor.mjs --url http://localhost:8080 --token "$TOKEN" --deep
 *   node scripts/doctor.mjs --url … --token … --json > data-health.json
 *
 * It reads the SAME report the superadmin Data Health page shows
 * (`GET /host/openwop-app/data-health`, ADR 1167), so the two cannot disagree.
 * Nothing is sent anywhere else: the report goes to your terminal, or to the
 * file you redirect it to. Send that file to whoever supports you if you want a
 * second opinion.
 *
 * `--deep` adds the counts that scan a table (records still missing a
 * tenant, media files still in the database, and the feature store's shape per
 * namespace, ADR 1180 P1). Skip it on a busy production
 * host; run it before an upgrade.
 *
 * Exit codes: 0 = nothing needs attention · 1 = at least one check needs
 * attention · 2 = the report could not be read (bad URL, bad token, old
 * version). `unknown` and `info` checks never fail the run: `unknown` means the
 * app cannot observe it (your backups), and tells you what to run instead.
 */
import { pathToFileURL } from 'node:url';

const MARK = { ok: 'OK  ', attention: 'FIX ', unknown: '??  ', info: 'note' };

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = { url: process.env.OPENWOP_URL ?? '', token: process.env.OPENWOP_TOKEN ?? '', deep: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') out.url = argv[++i] ?? '';
    else if (a === '--token') out.token = argv[++i] ?? '';
    else if (a === '--deep') out.deep = true;
    else if (a === '--json') out.json = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/**
 * Render a report as plain text.
 * @param {any} report
 * @returns {string}
 */
export function formatReport(report) {
  const lines = [];
  lines.push(`Data health — app ${report.appVersion} · ${report.profile} profile · ${report.generatedAt}`);
  const inst = report.install ?? {};
  if (inst.stamp) lines.push(`Install: ${inst.predatesStamp ? `existed before version tracking (upgraded from ${inst.version})` : `created on ${inst.version}`}`);
  const rec = formatRecovery(report.recovery);
  if (rec.length > 0) lines.push(...rec);
  lines.push('');
  for (const c of report.checks ?? []) {
    lines.push(`${MARK[c.status] ?? '    '}  ${c.label}: ${c.detail}`);
    if (c.action) lines.push(`        → ${c.action}`);
  }
  const jobs = report.conversions?.jobs ?? [];
  if (jobs.length > 0) {
    lines.push('', `Data conversions${report.conversions.paused ? ' (PAUSED)' : ''}:`);
    for (const j of jobs) {
      const left = j.remaining === null || j.remaining === undefined ? '' : ` · ${j.remaining} left`;
      // ADR 1235 E1 — `not-applicable`: the conversion does not apply to this install.
      if (j.status === 'not-applicable') {
        lines.push(`  n/a      ${j.id} — ${j.description} (does not apply here${j.notApplicableReason ? `: ${j.notApplicableReason}` : ''})`);
        continue;
      }
      // ADR 1235 E1 (grade) — started elsewhere, does not apply here: it blocks the next required stop.
      if (j.stalledHere) {
        lines.push(`  stalled  ${j.id} — ${j.description} (${j.processed} converted; started under an earlier setup, does not apply here${j.stalledHere.reason ? `: ${j.stalledHere.reason}` : ''}; blocks the next required stop)`);
        continue;
      }
      lines.push(`  ${j.status === 'done' ? 'done   ' : j.status === 'running' ? 'running' : 'pending'}  ${j.id} — ${j.description} (${j.processed} converted${left})`);
      if (j.lastError) lines.push(`           last error: ${j.lastError}`);
      const tallies = Object.entries(j.counters ?? {}).filter(([, n]) => typeof n === 'number');
      if (tallies.length > 0) lines.push(`           ${tallies.map(([k, n]) => `${k} ${n}`).join(' · ')}`);
    }
  }
  const shape = report.storeShape;
  if (shape) {
    lines.push('');
    if (shape.status === 'measured') {
      const table = shape.tableBytes === null || shape.tableBytes === undefined ? '' : ` · table ${kib(shape.tableBytes)} on disk`;
      lines.push(`Feature store: ${shape.totalRows} row(s), ${kib(shape.totalBytes)} of values in ${shape.groupCount} group(s)${table}`);
      const top = (shape.top ?? []).slice(0, 3);
      for (const g of top) lines.push(`  ${g.kind.padEnd(12)}  ${g.keyPrefix} — ${g.rows} row(s), ${kib(g.bytes)}`);
    } else if (shape.status === 'unsupported') {
      lines.push('Feature store: this storage cannot measure it.');
    } else {
      lines.push(`Feature store: ${shape.message ?? 'the measurement failed.'}`);
    }
  }
  const s = report.summary ?? {};
  lines.push('', `${s.ok ?? 0} ok · ${s.attention ?? 0} need attention · ${s.unknown ?? 0} the app cannot observe · ${s.info ?? 0} notes`);
  return lines.join('\n');
}

/**
 * ADR 1201 — the recovery tier: declared or assumed, and its targets. A
 * declaration, not a measurement: the restore drill is the proof.
 * @param {any} r
 * @returns {string[]}
 */
export function formatRecovery(r) {
  if (!r || typeof r.tier !== 'string') return [];
  const how = r.declared ? 'declared' : 'assumed; set OPENWOP_RECOVERY_TIER to declare it';
  const pitr = r.tier === 'small-team' ? ` · point-in-time recovery ${r.pitr ? 'on' : 'off'}` : '';
  const out = [`Recovery tier: ${r.tier}, ${how}${pitr}`];
  const t = r.targets;
  if (!t) {
    out.push('  Targets: none. The evaluation tier promises no recovery.');
    return out;
  }
  out.push(`  Targets: lose at most ${dur(Math.round(t.rpoSeconds / 60))} · serving again within ${dur(t.rtoMinutes)} · ${!t.ha ? 'no standby' : t.failoverMinutes === null ? 'automatic failover, in minutes' : `failover in about ${dur(t.failoverMinutes)}`}`);
  out.push(`  Drill: scripts/restore-drill.sh --tier ${r.tier}${r.tier === 'small-team' ? ` --pitr ${r.pitr ? 'on' : 'off'}` : ''} must restore within ${dur(t.drillRestoreBudgetMinutes)}`);
  return out;
}

/** @param {number} min @returns {string} */
function dur(min) {
  return min >= 60 && min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}

/** @param {number} bytes @returns {string} */
function kib(bytes) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** @param {any} report @returns {0 | 1} */
export function exitCodeFor(report) {
  return (report.summary?.attention ?? 0) > 0 ? 1 : 0;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`doctor: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.help || !args.url || !args.token) {
    console.error('usage: node scripts/doctor.mjs --url <app base url> --token <superadmin bearer token> [--deep] [--json]');
    console.error('       (or set OPENWOP_URL and OPENWOP_TOKEN)');
    process.exit(args.help ? 0 : 2);
  }
  const url = `${args.url.replace(/\/+$/, '')}/host/openwop-app/data-health${args.deep ? '?deep=true' : ''}`;
  let res;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${args.token}`, 'OpenWOP-Version': '2', accept: 'application/json' } });
  } catch (err) {
    console.error(`doctor: could not reach ${args.url}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? 'the token is missing, expired or not a superadmin'
      : res.status === 404
        ? 'this install is older than the Data Health report; upgrade first'
        : 'unexpected response';
    console.error(`doctor: ${url} answered ${res.status} — ${hint}`);
    process.exit(2);
  }
  const report = await res.json();
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(exitCodeFor(report));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
