/**
 * ADR 1107 P4 (ADR 1236 PR 8, #5788) — the build gate for adopter wording.
 *
 * An adopter rewords stock copy in `src/adopter/i18n/overrides/<locale>.ts`.
 * `check-i18n` (in `npm run build`) must fail the build when an override names a
 * key that does not exist upstream, changes the `{{param}}` set, or touches the
 * `auth`/`consent` namespaces, and must pass a well-formed override and a tree
 * with none. These run the REAL script against fixture trees through
 * `OPENWOP_GATE_SRC`, the same seam `gates.test.ts` uses.
 *
 * Sabotage that turns this red: in `scripts/check-i18n.mjs` check 6, delete the
 * `if (!stock.has(key)) { … continue; }` line (the missing-key case then exits 0),
 * or empty `PROTECTED_WORDING_NS` (the `auth` and `consent` cases exit 0).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'check-i18n.mjs');
let root: string;

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'owp-wording-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

/** A stock tree: one core, one feature and the protected area/feature catalogs. */
const STOCK: Record<string, string> = {
  'i18n/locales/en/common.ts': "export const messages = {\n  save: 'Save',\n} as const;\n",
  'features/projects/i18n/en.ts': 'export const messages = {\n'
    + "  listLede: 'Work containers — each project owns a board, memory, and assigned workflows.',\n"
    + '  projectCreated: "Project “{{name}}” created.",\n'
    + "  workflowCount_one: '{{count}} workflow',\n"
    + '} as const;\n',
  'auth/i18n/en.ts': "export const messages = {\n  signInFailed: 'Sign-in failed: {{code}}.',\n} as const;\n",
  'features/consent/i18n/en.ts': "export const messages = {\n  title: 'Your privacy choices',\n} as const;\n",
};

function runGate(overrides: string | null): { code: number; out: string } {
  const dir = mkdtempSync(join(root, 'src-'));
  const files = overrides === null ? STOCK : { ...STOCK, 'adopter/i18n/overrides/en.ts': overrides };
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  try {
    const out = execFileSync('node', [SCRIPT], {
      env: { ...process.env, OPENWOP_GATE_SRC: dir },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

const file = (body: string): string => `export const overrides = {\n${body}\n} as const;\n`;

describe('check-i18n check 6 — adopter wording overrides (ADR 1107 D3)', () => {
  it('passes a tree with no overrides file', () => {
    const r = runGate(null);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('adopter wording');
  });

  it('passes an override of an existing key with the same placeholders', () => {
    const r = runGate(file(
      "  projects: {\n    listLede: 'Jobs: each one owns a board, notes and its workflows.',\n"
      + "    projectCreated: 'Job {{name}} is ready.',\n    workflowCount_one: '{{count}} routine',\n  },",
    ));
    expect(r.out).not.toContain('adopter wording');
    expect(r.code).toBe(0);
  });

  it('FAILS an override of a key that does not exist upstream', () => {
    const r = runGate(file("  projects: { listLedeRenamed: 'Jobs.' },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain('projects:listLedeRenamed does not exist upstream');
  });

  it('FAILS an override of a namespace that does not exist upstream', () => {
    const r = runGate(file("  jobs: { listLede: 'Jobs.' },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("no 'jobs' namespace upstream");
  });

  it('FAILS an override whose placeholders differ from the stock string', () => {
    const r = runGate(file("  projects: { projectCreated: 'Job {{title}} is ready.' },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain('projects:projectCreated placeholders {title} differ from upstream {name}');
  });

  it('FAILS an override that drops a placeholder', () => {
    const r = runGate(file("  projects: { workflowCount_one: 'One routine' },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain('projects:workflowCount_one placeholders {} differ from upstream {count}');
  });

  it('FAILS an override in the auth namespace, even with matching placeholders', () => {
    const r = runGate(file("  auth: { signInFailed: 'Could not sign in: {{code}}.' },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("the 'auth' namespace carries security or legal copy");
  });

  it('FAILS an override in the consent namespace', () => {
    const r = runGate(file("  consent: { title: 'Cookies' },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain("the 'consent' namespace carries security or legal copy");
  });

  it('FAILS an override the gate cannot read as a literal', () => {
    const r = runGate(file("  projects: { listLede: `Jobs ${'x'}` },"));
    expect(r.code).toBe(1);
    expect(r.out).toContain('every override must be a literal key with a literal string');
  });
});
