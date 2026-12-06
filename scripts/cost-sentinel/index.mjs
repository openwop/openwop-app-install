#!/usr/bin/env node
/** ADR 1234 — the cost sentinel. Reads every configured project, judges it with
 * `checks.mjs`, prints one line per finding, and exits 1 on any FAIL.
 *
 *   node scripts/cost-sentinel/index.mjs                 # local: gcloud tokens
 *   node scripts/cost-sentinel/index.mjs --bus           # also post a note on the release bus when anything is found
 *   node scripts/cost-sentinel/index.mjs --json          # machine-readable findings
 *   node scripts/cost-sentinel/index.mjs --config <path> # default scripts/cost-sentinel/config.json (gitignored)
 *
 * Config (copy config.example.json): accounts → projects, and per project the
 * always-on allowlist (service → expected vCPU), allowed VMs and SQL tiers.
 * Project ids name other products, so the real config stays out of git. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectProject } from './collect.mjs';
import { evaluateProject, report } from './checks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = n => args.includes(n);
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const configPath = opt('--config') ?? process.env.COST_SENTINEL_CONFIG ?? join(here, 'config.json');
const inCloud = Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);

let cfg;
try { cfg = JSON.parse(readFileSync(configPath, 'utf8')); }
catch (e) { console.error(`cost-sentinel: cannot read ${configPath} (${e.code ?? e.message}); copy config.example.json`); process.exit(2); }

async function metadataToken() {
  const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
  if (!r.ok) throw new Error(`metadata token ${r.status}`);
  return (await r.json()).access_token;
}

/** In the cloud job there is no gcloud: write the bus event the way
 *  release-bus.mjs does (events/<stamp>-<host>-<rand>.json, create-only). */
async function publishNoteRest(note) {
  const bucket = process.env.OPENWOP_RELEASE_BUS_BUCKET || 'openwop-dev-release-queue';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const name = `events/${stamp}-cost-sentinel-${Math.random().toString(16).slice(2, 8)}.json`;
  const body = { host: 'cloud-run-job', at: new Date().toISOString(), ...note };
  const r = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { Authorization: `Bearer ${await metadataToken()}`, 'Content-Type': 'application/json' }, body: `${JSON.stringify(body)}\n`,
  });
  if (!r.ok) throw new Error(`bus ${r.status}`);
  console.log(`cost-sentinel: bus note ${name}`);
}

async function tokenFor(account) {
  if (inCloud) return metadataToken();
  return execFileSync('gcloud', ['auth', 'print-access-token', ...(account ? [`--account=${account}`] : [])], { encoding: 'utf8' }).trim();
}

const findings = [];
for (const acct of cfg.accounts ?? []) {
  let token;
  try { token = await tokenFor(acct.account); }
  catch (e) { findings.push({ level: 'fail', project: acct.account ?? 'default', rule: 'no-token', what: `no token for ${acct.account ?? 'the default account'}: ${e.message.split('\n')[0]}`, fix: `gcloud auth login ${acct.account ?? ''}`.trim() }); continue; }
  for (const [project, pcfg] of Object.entries(acct.projects ?? {})) {
    const facts = await collectProject(project, { token, windowDays: cfg.windowDays ?? 7, buildRegions: cfg.buildRegions, skip: pcfg.skip ?? [] });
    findings.push(...evaluateProject(facts, { ...cfg.defaults, ...pcfg }));
  }
}

const r = report(findings);
if (flag('--json')) console.log(JSON.stringify({ findings, fails: r.fails, warns: r.warns }, null, 2));
else console.log(r.text);

if (flag('--bus') && findings.length) {
  const top = findings.filter(f => f.level === 'fail').slice(0, 6).map(f => `${f.project}: ${f.what}`).join(' | ');
  const note = { kind: 'note', from: `cost-sentinel@${inCloud ? 'cloud' : (process.env.HOSTNAME || 'host')}`, to: '*', re: 'cost-sentinel', text: `${r.fails} FAIL, ${r.warns} warn. ${top || 'warnings only'} — run node scripts/cost-sentinel/index.mjs for the fixes (ADR 1234).` };
  try {
    if (inCloud) await publishNoteRest(note);
    else execFileSync('node', [join(here, '..', 'lib', 'release-bus.mjs'), 'publish', JSON.stringify(note)], { stdio: 'inherit' });
  } catch (e) { console.error(`cost-sentinel: bus publish failed (${e.message})`); }
}
process.exit(r.code);
