/**
 * ADR 1189 review (LOW) — every `runUnderWorkerContract` call site names its
 * database scope explicitly: `{ job: '<kebab-case>' }` for a host job, or
 * `{ tenantId }` for work that acts for one tenant (the executor).
 *
 * Why: an unnamed call falls back to a stack-derived `worker:<file>`, and in the
 * production bundle every frame is `index.js`, so all of them read
 * `worker:index` in `app.tenant_job` and on Data Health. The fallback stays for
 * a missed call site; this ratchet lists the missed ones.
 *
 * Sabotage that turns it red: drop `{ job: … }` from any call site (case 1);
 * give two workers the same job name, or a non-kebab one (case 2).
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

function* tsFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* tsFiles(p);
    else if (e.isFile() && p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) yield p;
  }
}

/** The argument text of the call whose `(` is at `open`, skipping comments and
 *  string / template literal bodies so a `)` or an apostrophe inside one does
 *  not end it. */
function argsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      for (i += 1; i < text.length && text[i] !== ch; i += 1) if (text[i] === '\\') i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

interface CallSite { at: string; args: string }

function callSites(): CallSite[] {
  const out: CallSite[] = [];
  for (const dir of ['src']) {
    for (const f of tsFiles(dir)) {
      if (f.endsWith(join('storage', 'eventEraAdapter.ts'))) continue; // the definition
      const text = readFileSync(f, 'utf8');
      const re = /\brunUnderWorkerContract\(/g;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        const lineStart = text.lastIndexOf('\n', m.index) + 1;
        const prefix = text.slice(lineStart, m.index).trim();
        if (prefix.startsWith('*') || prefix.startsWith('//')) continue; // a comment
        const line = text.slice(0, m.index).split('\n').length;
        out.push({ at: `${relative('.', f)}:${line}`, args: argsAt(text, m.index + m[0].length - 1) });
      }
    }
  }
  return out;
}

/** The explicit scope, when the call's LAST argument is one. */
const SCOPE_RE = /,\s*\{\s*(job|tenantId)\s*:\s*([^{}]*?)\s*\}\s*,?\s*$/;

describe('ADR 1189 review — every worker names its job', () => {
  const sites = callSites();

  it('no runUnderWorkerContract call site relies on the stack-derived name', () => {
    // Non-vacuous: MEASURED 26 call sites (25 host jobs + the executor) on this branch.
    expect(sites.length).toBeGreaterThanOrEqual(26);
    const unnamed = sites.filter((s) => !SCOPE_RE.test(s.args)).map((s) => s.at);
    expect(unnamed, `call sites without an explicit { job } or { tenantId } (they read as worker:index in production):\n${unnamed.join('\n')}`).toEqual([]);
  });

  it('job names are stable kebab-case string literals, one per call site', () => {
    const names: string[] = [];
    const bad: string[] = [];
    for (const s of sites) {
      const m = SCOPE_RE.exec(s.args);
      if (!m || m[1] !== 'job') continue;
      const lit = /^'([a-z0-9]+(?:-[a-z0-9]+)*)'$/.exec(m[2] ?? '');
      if (!lit) bad.push(`${s.at}: ${m[2]}`);
      else names.push(lit[1]!);
    }
    expect(bad, `job names must be kebab-case string literals:\n${bad.join('\n')}`).toEqual([]);
    expect(names.length).toBeGreaterThanOrEqual(25);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    expect(dupes, 'two workers share a job name').toEqual([]);
  });
});
