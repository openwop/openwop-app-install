/**
 * ADR 1242 D9 (P0a: items 1–6) — the alert-coverage ratchet.
 *
 *  1. `CHECK_CODES` equals the `id` / `code` / `status` literals the Data Health
 *     checks actually build, read from the source with the TypeScript parser
 *     (ternaries included). `DataHealthCheck` is a union over the map, so `tsc`
 *     refuses an undeclared code too; this test is the half vitest runs.
 *  2. Every `(id, code)` that can be `attention` fires a catalog signal or is a
 *     pinned exemption, never both. Catalog codes are real, never `ok`/`unknown`,
 *     and an `info`-only code is raised only with a reason.
 *  3. `ALERT_EXEMPTIONS` is shrink-only, pinned by name, and each entry is live.
 *  4. Every log-sourced signal's `msg` exists in `src/`; every registered
 *     integrity gauge has an entry or an exemption.
 *  5. Every signal names a heading in `docs/runbooks/data-alerts.md`, and every
 *     heading there belongs to a signal.
 *  6. No forbidden field on the `app_alert` line shape; an unknown or sourced
 *     `OPENWOP_DATA_ALERT_<SIGNAL>` override is refused.
 *  8. (P5) `scripts/ci.sh` exports the gate marker `OPENWOP_IN_GATE=1`. The
 *     refusals themselves are behaviour tests (adr1242-alert-pass,
 *     adr1242-instance-alerts, adr1242-alerts-routes).
 *
 * SABOTAGE RECIPE (P0a row; for the verifier, NOT run on the authoring machine).
 * Copy a file aside before each one and restore it by copy afterwards.
 *
 *  S1 (item 1) — in `src/features/data-health/service.ts`, the `conversions`
 *      `paused` push: change `code: 'paused'` to
 *      `code: conversions.jobs.length > 0 ? 'paused' : 'paused-idle'`.
 *      Expected red: "CHECK_CODES equals what the checks build" (diff names
 *      `conversions` / `paused-idle`). `tsc --noEmit` is red as well (TS2322,
 *      'paused-idle' is not a conversions code).
 *  S2 (item 2) — in `src/features/data-health/alertCatalog.ts`, delete the
 *      `data.tenant.context-latched` entry and its runbook section.
 *      Expected red: "every attention pair fires a signal or is exempt" (names
 *      `tenant-context/latched-off`), and in `adr1242-evaluate.test.ts`
 *      "tenant-context/latched-off pages on small-team and production".
 *  S3 (evaluate) — in `evaluateAlerts`, delete the line
 *      `if (c.status === 'ok') continue;`.
 *      Expected red: `adr1242-evaluate.test.ts` "ok never fires".
 *  S4 (item 3) — append a ninth entry to `ALERT_EXEMPTIONS`
 *      (e.g. `{ kind: 'check', checkId: 'conversions', code: 'paused', … }`).
 *      Expected red: "exemptions are shrink-only and pinned by name" and
 *      "every attention pair … never both".
 *  S5 (item 5) — rename the heading `## data pool pressure` in
 *      `docs/runbooks/data-alerts.md`. Expected red: "every signal has a runbook
 *      heading, and every heading a signal".
 *  S6 (item 6) — in `toAppAlertLine`, add `path: '/x'` to the returned object
 *      (and to `AppAlertLine`/`APP_ALERT_LINE_FIELDS` so it compiles). Expected
 *      red: "the app_alert line carries no forbidden field".
 *  S7 (item 4) — rename `'pg_pool_pressure'` in
 *      `src/observability/saturationProbe.ts`. Expected red: "every log-sourced
 *      signal's msg exists in src".
 *
 * The in-file SABOTAGE CONTROL cases plant S1's shape and a non-literal code in
 * a synthetic source, so the scan's own ability to see them is witnessed on
 * every run.
 */
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_CODES } from '../src/features/data-health/service.js';
import {
  ALERT_CATALOG, ALERT_EXEMPTIONS, ALERT_RUNBOOK_DOC, APP_ALERT_LINE_FIELDS, alertOverrideEnvName, exemptionKey,
  ALERT_TEST_SIGNALS, parseAlertOverrides, toAppAlertLine, toTestAlertLine, type AlertSignal, type CheckMatch,
} from '../src/features/data-health/alertCatalog.js';
import { RECOVERY_TIERS } from '../src/host/recoveryTier.js';
import { FORBIDDEN_LABELS } from '../src/observability/metrics.js';
import { SLO_CATALOG, githubAnchor } from '../src/observability/sloProjection.js';

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(BACKEND, '..', '..');
const SRC = join(BACKEND, 'src');
const DATA_HEALTH = join(SRC, 'features', 'data-health');

/* ── item 1: the source scan ───────────────────────────────────────────────── */

type CodeMap = Record<string, Record<string, string[]>>;
interface ScanResult { map: CodeMap; failures: string[]; objects: number }

const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);

/** The string literals an expression can evaluate to, through ternaries; null if any branch is not a literal. */
function literals(e: ts.Expression): string[] | null {
  const x = unwrap(e);
  if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return [x.text];
  if (ts.isConditionalExpression(x)) {
    const a = literals(x.whenTrue);
    const b = literals(x.whenFalse);
    return a && b ? [...a, ...b] : null;
  }
  return null;
}

/** `[code, status]` pairs. Two ternaries on the same condition pair branch by branch. */
function pairs(statusExpr: ts.Expression, codeExpr: ts.Expression): Array<[string, string]> | null {
  const s = unwrap(statusExpr);
  const c = unwrap(codeExpr);
  if (ts.isConditionalExpression(s) && ts.isConditionalExpression(c) && s.condition.getText() === c.condition.getText()) {
    const t = pairs(s.whenTrue, c.whenTrue);
    const f = pairs(s.whenFalse, c.whenFalse);
    return t && f ? [...t, ...f] : null;
  }
  const ss = literals(s);
  const cs = literals(c);
  if (!ss || !cs) return null;
  return cs.flatMap((code) => ss.map((st): [string, string] => [code, st]));
}

function prop(o: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return o.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && p.name.text === name);
}

/** `id: '…'`, or shorthand `id` bound by the nearest enclosing `const id = '…'`. */
function resolveId(o: ts.ObjectLiteralExpression): string | null {
  const p = prop(o, 'id');
  if (!p) return null;
  if (ts.isPropertyAssignment(p)) {
    const l = literals(p.initializer);
    return l && l.length === 1 ? (l[0] ?? null) : null;
  }
  for (let n: ts.Node | undefined = o.parent; n; n = n.parent) {
    if (!ts.isBlock(n) && !ts.isSourceFile(n)) continue;
    for (const st of n.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === 'id' && d.initializer) {
          const l = literals(d.initializer);
          if (l && l.length === 1) return l[0] ?? null;
        }
      }
    }
  }
  return null;
}

/** Every object literal with a `code` and an `id` or `label` is a check. */
function scanChecks(files: ReadonlyArray<{ file: string; text: string }>): ScanResult {
  const map: CodeMap = {};
  const failures: string[] = [];
  let objects = 0;
  for (const { file, text } of files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const stack: ts.Node[] = [sf];
    while (stack.length > 0) {
      const n = stack.pop();
      if (!n) break;
      if (ts.isObjectLiteralExpression(n)) {
        const code = prop(n, 'code');
        if (code && (prop(n, 'id') || prop(n, 'label'))) {
          objects += 1;
          const at = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
          const id = resolveId(n);
          const status = prop(n, 'status');
          const ps = code && ts.isPropertyAssignment(code) && status && ts.isPropertyAssignment(status) ? pairs(status.initializer, code.initializer) : null;
          if (id === null) failures.push(`${at}: the check's id is not a literal (or a const id = '…' in scope)`);
          else if (ps === null) failures.push(`${at}: ${id}: code and status must be literals or ternaries of literals`);
          else {
            const byCode = (map[id] ??= {});
            for (const [c, s] of ps) {
              const list = (byCode[c] ??= []);
              if (!list.includes(s)) list.push(s);
            }
          }
        }
      }
      n.forEachChild((child) => { stack.push(child); });
    }
  }
  for (const byCode of Object.values(map)) for (const list of Object.values(byCode)) list.sort();
  return { map, failures, objects };
}

const declared: CodeMap = Object.fromEntries(Object.entries(CHECK_CODES).map(([id, codes]) => [
  id, Object.fromEntries(Object.entries(codes).map(([code, statuses]) => [code, [...statuses].sort()])),
]));

/** `id/code` pairs a scan found that `CHECK_CODES` does not declare. */
function undeclared(map: CodeMap): string[] {
  return Object.entries(map).flatMap(([id, byCode]) => Object.keys(byCode).filter((code) => declared[id]?.[code] === undefined).map((code) => `${id}/${code}`));
}

const DATA_HEALTH_SOURCES = readdirSync(DATA_HEALTH).filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: `features/data-health/${f}`, text: readFileSync(join(DATA_HEALTH, f), 'utf8') }));
const scanned = scanChecks(DATA_HEALTH_SOURCES);

const attentionPairs = Object.entries(declared).flatMap(([id, byCode]) =>
  Object.entries(byCode).filter(([, st]) => st.includes('attention')).map(([code]) => `${id}/${code}`)).sort();

describe('ADR 1242 D9 item 1 — CHECK_CODES is what the checks build', () => {
  it('scanned the checks (anti-vacuity)', () => {
    expect(Object.keys(declared)).toHaveLength(35); // + value-cap (ADR 1220 P1), + tenant-index-agreement (ADR 1220 P10), + lock-fence (ADR 1223 P5), + subject-rights (ADR 1227 P7), + run-cost (ADR 1226 P5b), + class-retention (ADR 1221 P2b), + run-child-integrity (ADR 1222), + storage-growth (ADR 1221 P6), + restore-drill (ADR 1242 P0b), + alerting (ADR 1242 P1b), + undeclared-collections (ADR 1217 P2), + vector-search and search-embedder (ADR 1225 P5)
    expect(attentionPairs).toHaveLength(46); // value-cap/refused (ADR 1220 P1); 42 literal (subject-rights uncovered and requests-due, ADR 1227 P7; run-cost/mismatch, ADR 1226 P5b; backups 2 + restore-drill 2, ADR 1242 P0b; alerting/evaluator-stalled, P1b; alerting/test-stale, P5; vector-search 3, ADR 1225 D5) + analytics-export/engine-unavailable + collection-schemas/invalid + storage-growth/over-budget
    expect(scanned.objects).toBeGreaterThanOrEqual(95); // 101 check objects in service.ts at P0a
  });

  it('every check object has a literal id, code and status', () => {
    expect(scanned.failures).toEqual([]);
  });

  it('CHECK_CODES equals what the checks build (ids, codes, statuses)', () => {
    expect(scanned.map).toEqual(declared);
  });

  it('a computed status is declared with both statuses', () => {
    expect(declared['analytics-export']?.['engine-unavailable']).toEqual(['attention', 'info']);
    expect(declared['collection-schemas']?.invalid).toEqual(['attention', 'info']);
  });

  it('SABOTAGE CONTROL — an undeclared code chosen by a ternary is seen', () => {
    const planted = scanChecks([{
      file: 'planted.ts',
      text: "export function f(x: boolean) { return { id: 'conversions', label: 'L', status: 'attention', code: x ? 'paused' : 'paused-idle', detail: '' }; }",
    }]);
    expect(planted.failures).toEqual([]);
    expect(undeclared(planted.map)).toEqual(['conversions/paused-idle']);
  });

  it('SABOTAGE CONTROL — a code from a variable, and a shorthand id with no const, are refused', () => {
    const planted = scanChecks([{
      file: 'planted.ts',
      text: "const k = 'x'; export const a = { id: 'conversions', label: 'L', status: 'ok', code: k, detail: '' };\nexport function g(id: string) { return { id, label: 'L', status: 'ok', code: 'none', detail: '' }; }",
    }]);
    expect(planted.failures).toHaveLength(2);
  });
});

/* ── item 2: every attention pair fires or is exempt ───────────────────────── */

const checkSignals = ALERT_CATALOG.filter((s) => s.source.kind === 'check');
const matchesOf = (s: AlertSignal): readonly CheckMatch[] => (s.source.kind === 'check' ? s.source.match : []);
const mapped = new Map<string, string[]>();
for (const s of checkSignals) {
  for (const m of matchesOf(s)) {
    const codes: readonly string[] = m.codes;
    for (const code of codes) mapped.set(`${m.checkId}/${code}`, [...(mapped.get(`${m.checkId}/${code}`) ?? []), s.name]);
  }
}
const exemptChecks = new Set(ALERT_EXEMPTIONS.filter((e) => e.kind === 'check').map((e) => exemptionKey(e).slice('check:'.length)));

describe('ADR 1242 D9 item 2 — every attention pair fires a signal or is exempt', () => {
  it('every attention pair fires a signal or is exempt, never both', () => {
    const missing = attentionPairs.filter((p) => !mapped.has(p) && !exemptChecks.has(p));
    const both = attentionPairs.filter((p) => mapped.has(p) && exemptChecks.has(p));
    expect(missing, 'Add an alertCatalog.ts entry (ADR 1242 D5) or a reviewed exemption').toEqual([]);
    expect(both).toEqual([]);
  });

  it('pins the D5 mapping for the isolation pairs', () => {
    expect(mapped.get('tenant-context/latched-off')).toEqual(['data.tenant.context-latched']);
    expect(mapped.get('rls-enforce/blocked')).toEqual(['data.rls.enforce-blocked']);
    expect(mapped.get('rls-shadow/not-observable')).toEqual(['data.isolation.posture']);
  });

  it('every catalog code is a real code that can be attention or info, and an info-only code says why it is raised', () => {
    const problems: string[] = [];
    for (const s of checkSignals) {
      for (const m of matchesOf(s)) {
        const codes: readonly string[] = m.codes;
        if (codes.length === 0) problems.push(`${s.name}: ${m.checkId}: no codes`);
        for (const code of codes) {
          const st = declared[m.checkId]?.[code];
          if (!st) { problems.push(`${s.name}: ${m.checkId}/${code} is not in CHECK_CODES`); continue; }
          if (st.some((x) => x === 'ok' || x === 'unknown')) problems.push(`${s.name}: ${m.checkId}/${code} can be ${st.join('/')}; ok never fires and unknown is unobservable`);
          if (!st.includes('attention') && !(m.raise && m.raise.trim().length > 0)) problems.push(`${s.name}: ${m.checkId}/${code} is info-only and has no raise reason`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

/* ── item 3: exemptions are shrink-only ────────────────────────────────────── */

/** SHRINK-ONLY. Removing a name is fine; adding one needs a new ADR 1242 row. */
const PINNED_EXEMPTIONS = [
  'check:alerting/evaluator-stalled', // ADR 1242 D5: circular, carried by data.evaluator.silent (P1b)
  'check:database/sqlite',
  'check:media-bytes/in-database',
  'check:object-storage/none',
  'check:secret-wrapping/local',
  'gauge:cms',
  'gauge:commerce-catalog-index',
  'gauge:run-children', // ADR 1242 D5 addition 2026-12-16 (ADR 1222's gauge)
  'gauge:run-cost', // ADR 1242 D5 addition 2026-12-24 (ADR 1226 P5b's reconcile)
  'gauge:tenant-index-agreement', // ADR 1242 D5 addition 2026-12-25 (ADR 1220 P10's agreement gauge)
  'gauge:tutorials',
  'log:pg_rls_enforce_blocked',
] as const;

/* ── items 3 and 4 read the whole of src/ ──────────────────────────────────── */

const SRC_FILES = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(SRC, f), 'utf8') }));
const CATALOG_FILE = join('features', 'data-health', 'alertCatalog.ts');
const OTHER_SRC = SRC_FILES.filter((f) => f.file !== CATALOG_FILE);
const msgExists = (msg: string): boolean => OTHER_SRC.some((f) => f.text.includes(`'${msg}'`));

const GAUGE_DEF = join('host', 'integrityGauges.ts');
const gaugeCalls = OTHER_SRC.filter((f) => f.file !== GAUGE_DEF).flatMap((f) => [...f.text.matchAll(/registerIntegrityGauge\(/g)].map(() => f.file));
const registeredGauges = OTHER_SRC.filter((f) => f.file !== GAUGE_DEF)
  .flatMap((f) => [...f.text.matchAll(/registerIntegrityGauge\(\s*(['"])([^'"]+)\1/g)].map((m) => m[2] ?? ''))
  .sort();

describe('ADR 1242 D9 item 3 — exemptions are shrink-only, reasoned and live', () => {
  const keys = ALERT_EXEMPTIONS.map(exemptionKey);

  it('exemptions are shrink-only and pinned by name', () => {
    const pinned: readonly string[] = PINNED_EXEMPTIONS;
    expect(keys.filter((k) => !pinned.includes(k)), 'A new exemption needs a new ADR 1242 row raising this pin').toEqual([]);
    expect(keys.length).toBeLessThanOrEqual(PINNED_EXEMPTIONS.length);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('every exemption has a reason and an ADR', () => {
    expect(ALERT_EXEMPTIONS.filter((e) => e.reason.trim().length < 20 || !/^ADR \d{4}/.test(e.adr)).map(exemptionKey)).toEqual([]);
  });

  it('every exemption is live: an attention pair, a logged msg, or a registered gauge', () => {
    const dead = ALERT_EXEMPTIONS.filter((e) => {
      if (e.kind === 'check') return !(declared[e.checkId]?.[e.code] ?? []).includes('attention');
      if (e.kind === 'log') return !msgExists(e.msg);
      return !registeredGauges.includes(e.name);
    }).map(exemptionKey);
    expect(dead, 'A dead exemption is removed, which the pin allows').toEqual([]);
  });
});

describe('ADR 1242 D9 item 4 — log lines and integrity gauges', () => {
  it("every log-sourced signal's msg exists in src", () => {
    const missing: string[] = [];
    for (const s of ALERT_CATALOG) {
      if (s.source.kind !== 'log') continue;
      const msg = s.source.msg;
      if (!msgExists(msg)) missing.push(`${s.name}: '${msg}'`);
      const field = s.source.field;
      if (field !== undefined && !OTHER_SRC.some((f) => f.text.includes(`'${msg}'`) && f.text.includes(field))) missing.push(`${s.name}: field ${field} next to '${msg}'`);
    }
    expect(missing).toEqual([]);
  });

  it('P4: every log-sourced signal is counted where it is logged (countAlertLogEvent beside the line)', () => {
    const uncounted: string[] = [];
    for (const s of ALERT_CATALOG) {
      if (s.source.kind !== 'log') continue;
      const msg = s.source.msg;
      if (!OTHER_SRC.some((f) => f.text.includes(`countAlertLogEvent('${msg}')`))) uncounted.push(s.name);
    }
    expect(uncounted, 'a log signal with no counter can never fire').toEqual([]);
  });

  it('every integrity gauge is registered by a literal name (the scan cannot be stepped around)', () => {
    expect(registeredGauges.length).toBe(gaugeCalls.length);
    expect(registeredGauges).toEqual(['cms', 'commerce-catalog-index', 'run-children', 'run-cost', 'tenant-index-agreement', 'tutorials']);
  });

  it('every registered integrity gauge has a catalog entry or an exemption', () => {
    const exemptGauges = ALERT_EXEMPTIONS.flatMap((e) => (e.kind === 'gauge' ? [e.name] : []));
    expect(registeredGauges.filter((g) => !exemptGauges.includes(g))).toEqual([]);
  });
});

/* ── item 5: the runbook ───────────────────────────────────────────────────── */

const RUNBOOK_TEXT = readFileSync(join(REPO_ROOT, ALERT_RUNBOOK_DOC), 'utf8');
const HEADINGS = [...RUNBOOK_TEXT.matchAll(/^## (.+)$/gm)].map((m) => (m[1] ?? '').trim());

describe('ADR 1242 D9 item 5 — every signal has a runbook heading', () => {
  it('every signal has a runbook heading, and every heading a signal', () => {
    const named = ALERT_CATALOG.map((s) => s.runbook);
    // P5 — the two test alerts share one heading of their own.
    const testHeadings = [...new Set(ALERT_TEST_SIGNALS.map((t) => t.runbook))];
    expect(testHeadings.filter((h) => named.includes(h)), 'a test alert must not point at a real signal\'s section').toEqual([]);
    const all = [...named, ...testHeadings];
    expect(all.filter((h) => !HEADINGS.includes(h))).toEqual([]);
    expect(HEADINGS.filter((h) => !all.includes(h))).toEqual([]);
    expect(new Set(named).size).toBe(named.length);
  });

  it('headings are punctuation-free, so every renderer agrees on the anchor', () => {
    expect(HEADINGS.filter((h) => !/^[A-Za-z0-9]+(?:[ -][A-Za-z0-9]+)*$/.test(h))).toEqual([]);
    const anchors = HEADINGS.map(githubAnchor);
    expect(new Set(anchors).size).toBe(anchors.length);
  });
});

/* ── item 6: the line shape and the overrides ──────────────────────────────── */

describe('ADR 1242 D9 item 6 — no forbidden field; overrides are closed', () => {
  const fields = Object.keys(APP_ALERT_LINE_FIELDS);

  it('the app_alert line carries no forbidden field', () => {
    expect(fields.filter((f) => FORBIDDEN_LABELS.includes(f))).toEqual([]);
    for (const named of ['path', 'tenantId', 'userId', 'severity', 'detail', 'params']) expect(fields).not.toContain(named);
    for (const s of ALERT_CATALOG) {
      for (const tier of RECOVERY_TIERS) {
        const line = toAppAlertLine({ signal: s.name, owner: s.owner, scope: s.scope, severity: 'ticket', checkId: 'x', code: 'y', observed: 1, threshold: s.threshold.value }, tier, 'firing');
        expect(Object.keys(line).filter((k) => !fields.includes(k)), s.name).toEqual([]);
        expect(line.runbook).toBe(`${ALERT_RUNBOOK_DOC}#${githubAnchor(s.runbook)}`);
      }
    }
  });

  it('the test-alert lines carry no forbidden field and name no catalog signal (P5)', () => {
    const catalogNames = ALERT_CATALOG.map((s) => s.name);
    for (const t of ALERT_TEST_SIGNALS) {
      expect(catalogNames).not.toContain(t.name);
      for (const tier of RECOVERY_TIERS) {
        const line = toTestAlertLine(t, tier);
        expect(Object.keys(line).filter((k) => !fields.includes(k)), t.name).toEqual([]);
        expect(line).toMatchObject({ source: 'data-health', signal: t.name, alertSeverity: t.severity, state: 'firing', tier });
        expect(line.runbook).toBe(`${ALERT_RUNBOOK_DOC}#${githubAnchor(t.runbook)}`);
      }
    }
    // One of each severity: the two routes most packs deliver differently.
    expect(ALERT_TEST_SIGNALS.map((t) => t.severity).sort()).toEqual(['page', 'ticket']);
  });

  it('an unknown OPENWOP_DATA_ALERT_<SIGNAL> name is refused', () => {
    expect(() => parseAlertOverrides({ OPENWOP_DATA_ALERT_DATA_NOPE: '1' })).toThrow(/names no alert signal/);
    // Refused whatever the value: a typo must not pass for an unset variable.
    expect(() => parseAlertOverrides({ OPENWOP_DATA_ALERT_DATA_POOL_PRESURE: '' })).toThrow(/names no alert signal/);
  });

  it('an override of a sourced threshold is refused; a chosen one is read', () => {
    expect(() => parseAlertOverrides({ OPENWOP_DATA_ALERT_DATA_SECRETS_UNREADABLE: '2' })).toThrow(/sourced/);
    expect(() => parseAlertOverrides({ OPENWOP_DATA_ALERT_DATA_POOL_PRESSURE: 'lots' })).toThrow(/positive number/);
    expect(parseAlertOverrides({ OPENWOP_DATA_ALERT_DATA_POOL_PRESSURE: '5', OPENWOP_DATA_ALERTS: 'off', OPENWOP_DATA_ALERTS_DRIVER: 'timer' }))
      .toEqual(new Map([['data.pool.pressure', 5]]));
  });

  it('override names are unique, and only the D5 "chosen" thresholds are overridable', () => {
    const names = ALERT_CATALOG.map(alertOverrideEnvName);
    expect(new Set(names).size).toBe(names.length);
    expect(ALERT_CATALOG.filter((s) => s.threshold.chosen).map((s) => s.name).sort()).toEqual(['data.conversions.paused', 'data.pool.pressure']);
  });
});

/* ── catalog sanity ────────────────────────────────────────────────────────── */

describe('ADR 1242 D1 — the catalog is well formed', () => {
  it('names are unique, dotted, lower-case, and owned by their prefix', () => {
    const names = ALERT_CATALOG.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => !/^(data|slo)\.[a-z]+(\.[a-z]+(-[a-z]+)*)+$/.test(n))).toEqual([]);
    expect(ALERT_CATALOG.filter((s) => (s.owner === 'slo') !== s.name.startsWith('slo.')).map((s) => s.name)).toEqual([]);
  });

  it('every severity map covers every recovery tier, and every threshold names its source', () => {
    for (const s of ALERT_CATALOG) {
      expect(Object.keys(s.severity).sort(), s.name).toEqual([...RECOVERY_TIERS].sort());
      expect(s.threshold.source.trim().length, s.name).toBeGreaterThan(5);
      for (const m of matchesOf(s)) if (m.severity) expect(Object.keys(m.severity).sort(), s.name).toEqual([...RECOVERY_TIERS].sort());
    }
  });

  it('slo.http.availability is read from SLO_CATALOG A1, never retyped', () => {
    const a1 = SLO_CATALOG.find((x) => x.id === 'A1');
    const sig = ALERT_CATALOG.find((s) => s.name === 'slo.http.availability');
    expect(a1?.objective.kind).toBe('ratio_min');
    const value = a1 && a1.objective.kind === 'ratio_min' ? a1.objective.value : NaN;
    expect(sig?.threshold.value).toBeCloseTo(1 - value, 9);
    expect(sig?.severity['small-team']).toBe(a1?.severity);
    expect(sig?.severity.production).toBe(a1?.severity);
    expect(sig?.source).toEqual({ kind: 'platform', sloId: 'A1' });
  });

  it('holds only signals whose source is on main (P0a scope)', () => {
    // These land with their sources (ADR 1222, 1216 P6, 1223, and this ADR's
    // P1). Adding one early would alert on nothing. P0b landed
    // data.backups.report-missing with the D4 split.
    // P5 landed data.alerting.test-stale with the alert-test report.
    const notYet = ['data.run-children.orphaned', 'data.lock.fenced', 'data.evaluator.silent'];
    expect(ALERT_CATALOG.map((s) => s.name).filter((n) => notYet.includes(n))).toEqual([]);
    expect(ALERT_CATALOG).toHaveLength(35); // + data.values.too-large (ADR 1220 P1), + data.privacy.uncovered-erasers, data.privacy.requests-due (ADR 1227 P7), + data.cost.run-mismatch (ADR 1226 P5b), + data.vector.degraded (ADR 1225 D5), + data.backups.stale, data.drill.failed, data.drill.overdue (#6722), + data.storage.over-budget (ADR 1221 P6), + data.backups.report-missing (ADR 1242 P0b), + data.alerting.test-stale (P5)
  });
});

/* ── item 8: the gate marker ───────────────────────────────────────────────── */

describe('ADR 1242 D9 item 8 — the gate exports the marker every deliverer checks', () => {
  it('scripts/ci.sh exports OPENWOP_IN_GATE=1 at top level, before any stage runs', () => {
    const ci = readFileSync(join(REPO_ROOT, 'scripts', 'ci.sh'), 'utf8');
    const lines = ci.split('\n');
    const at = lines.findIndex((l) => l === 'export OPENWOP_IN_GATE=1');
    expect(at, 'ci.sh must export OPENWOP_IN_GATE=1 unindented (top level, not inside a function or branch)').toBeGreaterThan(-1);
    // Before the first vitest invocation, so every suite and boot inherits it.
    const firstVitest = lines.findIndex((l) => /vitest/.test(l) && !l.trimStart().startsWith('#'));
    expect(firstVitest === -1 || at < firstVitest).toBe(true);
  });
});
