#!/usr/bin/env node
/**
 * alert-notify.mjs — the notifier: this install's alerts, posted to a webhook
 * you own (ADR 1242 D6). For packs whose platform does not deliver alerts
 * itself: the Compose sidecar (deploy/compose/docker-compose.alerts.yml), a
 * Fly Machine or Render cron job, or a machine at home (`notifier-home`).
 *
 * One run:
 *   1. POST <app>/host/openwop-app/data-health/alerts/evaluate  (ask for a pass)
 *   2. GET  <app>/host/openwop-app/data-health/alerts           (the stored state)
 *   3. post each alert that started firing, and each one that stopped, to
 *      OPENWOP_ALERT_WEBHOOK_URL, once. Silenced signals are not posted.
 * Run it every 15 minutes (the sidecar does). It keeps no alert state of its
 * own: the app decides what is firing. It remembers only which
 * (signal, scope, since) it already posted, so a firing alert is posted once
 * and its end is posted once.
 *
 * The alerts routes belong to the `data-health` feature, which ships in the
 * non-sellable `operator-console` grouping (ADR 1241 U8). A distribution built
 * without that grouping has no alerts endpoint, so the notifier pages
 * `notifier.backend-unreachable` against it.
 *
 * A backend that does not answer is itself a page
 * (`notifier.backend-unreachable`), posted once per outage and resolved when it
 * answers again. If the whole host is down, a sidecar on that host is down with
 * it: watch the host from somewhere else as well.
 *
 * Environment:
 *   OPENWOP_ALERTS_URL         the app's base URL (required)
 *   OPENWOP_ALERTS_TOKEN       the alerts token, as the backend has it (required)
 *   OPENWOP_ALERT_WEBHOOK_URL  where to post: ntfy, a Slack-compatible incoming
 *                              webhook, or any HTTP(S) endpoint (required)
 *   OPENWOP_ALERT_STATE_FILE   what was posted (default ./alert-notify-state.json)
 *   OPENWOP_ALERT_SILENCES     silences file (default ./silences.json; missing = none)
 *
 * Silences (acknowledgement belongs to the deliverer, ADR 1242 D2):
 *   alert-notify.mjs --silence <signal> --for <N>h|<N>d   silence a signal until then
 *   alert-notify.mjs --unsilence <signal>
 *   alert-notify.mjs --silences                           list them
 * The file is `{ "<signal>": "<ISO time it ends>" }`. The app keeps emitting
 * while a signal is silenced, so the record stays whole.
 *
 * Exit codes: 0 done; 1 a webhook post failed (it is retried next run);
 * 2 bad configuration or usage; 4 refused here, under a gate (OPENWOP_IN_GATE
 * or CI is set): nothing pages from inside a gate, and nothing was sent.
 * The token is never printed.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const EVALUATE_PATH = '/host/openwop-app/data-health/alerts/evaluate';
export const ALERTS_PATH = '/host/openwop-app/data-health/alerts';
export const UNREACHABLE = 'notifier.backend-unreachable';
const TIMEOUT_MS = 15_000;

/** ADR 1242 D7: the marker every deliverer checks. `0` is not a gate. */
export function underGate(env) {
  const g = env.OPENWOP_IN_GATE;
  return (g !== undefined && g !== '' && g !== '0') || (env.CI !== undefined && env.CI !== '');
}

export const keyOf = (a) => `${a.scope}|${a.signal}|${a.since ?? ''}`;

/** Silences still in force at `now`: signal → end (ms). Unreadable entries are dropped. */
export function activeSilences(silences, now) {
  const out = new Map();
  if (silences === null || typeof silences !== 'object' || Array.isArray(silences)) return out;
  for (const [signal, until] of Object.entries(silences)) {
    const t = typeof until === 'string' ? Date.parse(until) : NaN;
    if (Number.isFinite(t) && t > now) out.set(signal, t);
  }
  return out;
}

/**
 * Pure: what to post. `current` is the alerts now firing (from the app, plus
 * the synthetic unreachable alert); `posted` is what was posted before (key →
 * alert). A silenced signal is neither posted nor remembered, so it is posted
 * when its silence ends if it is still firing. An alert that was posted and no
 * longer fires is posted as resolved, silenced or not.
 */
export function plan(current, posted, silences, now) {
  const silent = activeSilences(silences, now);
  const firing = [];
  const resolved = [];
  const seen = new Set();
  for (const a of current) {
    const k = keyOf(a);
    seen.add(k);
    if (posted[k] === undefined && !silent.has(a.signal)) firing.push(a);
  }
  for (const [k, a] of Object.entries(posted)) if (!seen.has(k)) resolved.push(a);
  return { firing, resolved };
}

/** The webhook body: one alert, Slack-compatible `text` plus the fields. */
export function message(a, state, install) {
  const sev = a.severity === 'page' ? 'PAGE' : 'TICKET';
  const since = a.since ? ` since ${a.since}` : '';
  const what = state === 'resolved' ? 'resolved' : `firing${since}`;
  const where = a.scope === 'instance' ? ' (one server instance)' : '';
  return {
    text: `[${sev}] ${a.signal} ${what} on ${install}${where}. Runbook: docs/runbooks/data-alerts.md`,
    source: 'openwop-app',
    install,
    signal: a.signal,
    severity: a.severity,
    scope: a.scope,
    state,
    since: a.since ?? null,
  };
}

function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

async function call(url, init) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { res };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function parseDuration(s) {
  const m = /^(\d+)([hd])$/.exec(String(s ?? ''));
  if (!m) return null;
  return Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000);
}

function silencesCommand(args, env, now) {
  const path = env.OPENWOP_ALERT_SILENCES || './silences.json';
  const current = readJson(path, {});
  const file = current !== null && typeof current === 'object' && !Array.isArray(current) ? current : {};
  if (args[0] === '--silences') {
    const live = activeSilences(file, now);
    if (live.size === 0) console.log('no silences in force');
    for (const [s, t] of live) console.log(`${s} until ${new Date(t).toISOString()}`);
    return 0;
  }
  const signal = args[1];
  if (!signal || !/^[a-z0-9][a-z0-9.-]*$/.test(signal)) { console.error('alert-notify: name a signal, e.g. data.pool.pressure'); return 2; }
  if (args[0] === '--unsilence') {
    delete file[signal];
    writeJsonAtomic(path, file);
    console.log(`${signal} is no longer silenced`);
    return 0;
  }
  const ms = args[2] === '--for' ? parseDuration(args[3]) : null;
  if (ms === null || ms <= 0) { console.error('alert-notify: --silence <signal> --for <N>h|<N>d'); return 2; }
  file[signal] = new Date(now + ms).toISOString();
  writeJsonAtomic(path, file);
  console.log(`${signal} silenced until ${file[signal]}`);
  return 0;
}

export async function main(args, env = process.env, now = Date.now()) {
  // The marker first, before anything else: a gate must never post.
  if (underGate(env)) {
    console.error('alert-notify: refused: this runs under a gate (OPENWOP_IN_GATE or CI is set); nothing was sent');
    return 4;
  }
  if (args[0] === '--silence' || args[0] === '--unsilence' || args[0] === '--silences') return silencesCommand(args, env, now);
  if (args.length > 0) { console.error(`alert-notify: unknown argument '${args[0]}'`); return 2; }

  const base = String(env.OPENWOP_ALERTS_URL ?? '').replace(/\/+$/, '');
  const token = env.OPENWOP_ALERTS_TOKEN ?? '';
  const hook = env.OPENWOP_ALERT_WEBHOOK_URL ?? '';
  for (const [name, v] of [['OPENWOP_ALERTS_URL', base], ['OPENWOP_ALERT_WEBHOOK_URL', hook]]) {
    if (!/^https?:\/\/\S+$/.test(v)) { console.error(`alert-notify: set ${name} to an http(s) URL`); return 2; }
  }
  if (token === '') { console.error('alert-notify: set OPENWOP_ALERTS_TOKEN to the alerts token the backend has'); return 2; }
  const statePath = env.OPENWOP_ALERT_STATE_FILE || './alert-notify-state.json';
  const silences = readJson(env.OPENWOP_ALERT_SILENCES || './silences.json', {});
  const stored = readJson(statePath, { posted: {} });
  const posted = stored && typeof stored.posted === 'object' && stored.posted !== null ? { ...stored.posted } : {};
  const auth = { authorization: `Bearer ${token}`, 'OpenWOP-Version': '2', accept: 'application/json' };

  // 1. Ask for a pass. Its answer does not matter: a slot already taken is fine.
  await call(`${base}${EVALUATE_PATH}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' });

  // 2. Read the stored state. No answer is a page.
  const current = [];
  const got = await call(`${base}${ALERTS_PATH}`, { headers: auth });
  let reason = null;
  if (got.error) reason = `no answer (${got.error})`;
  else if (!got.res.ok) reason = got.res.status === 404 ? '404: the alerts token does not match, this install predates the alerts routes, or its build leaves out data-health (the operator-console grouping)' : `HTTP ${got.res.status}`;
  if (reason === null) {
    let body;
    try { body = await got.res.json(); } catch { reason = 'an unreadable answer'; }
    // A 200 the notifier cannot fully read is unreadable, never "nothing firing":
    // reading it as empty would post `resolved` for everything posted before.
    if (reason === null && !Array.isArray(body?.alerts)) reason = 'an answer with no alerts list';
    if (reason === null) {
      for (const a of body.alerts) {
        if (!a || typeof a.signal !== 'string' || (a.severity !== 'page' && a.severity !== 'ticket')) { reason = 'an alert entry it cannot read'; break; }
        current.push({ signal: a.signal, severity: a.severity, scope: a.scope === 'instance' ? 'instance' : 'install', since: typeof a.since === 'string' ? a.since : null });
      }
      if (reason !== null) current.length = 0;
    }
  }
  if (reason !== null) {
    console.error(`alert-notify: the backend gave ${reason}`);
    // One page per outage: `since` is the first run that saw it, kept from the state.
    const prior = Object.values(posted).find((a) => a.signal === UNREACHABLE);
    current.push({ signal: UNREACHABLE, severity: 'page', scope: 'install', since: prior?.since ?? new Date(now).toISOString() });
    // Do not resolve what the app last reported just because it cannot be read.
    for (const a of Object.values(posted)) if (a.signal !== UNREACHABLE) current.push(a);
  }

  // 3. Post the changes.
  const install = base;
  const { firing, resolved } = plan(current, posted, silences, now);
  let failed = 0;
  const send = async (a, state) => {
    const r = await call(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message(a, state, install)) });
    if (r.error || !r.res.ok) {
      failed += 1;
      console.error(`alert-notify: could not post ${a.signal} ${state} to the webhook: ${r.error ?? `HTTP ${r.res.status}`}`);
      return false;
    }
    console.log(`alert-notify: posted ${a.signal} ${state}`);
    return true;
  };
  for (const a of firing) if (await send(a, 'firing')) posted[keyOf(a)] = a;
  for (const a of resolved) if (await send(a, 'resolved')) delete posted[keyOf(a)];
  writeJsonAtomic(statePath, { posted });
  if (firing.length === 0 && resolved.length === 0) console.log(`alert-notify: nothing new (${current.length} firing)`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main(process.argv.slice(2)));
