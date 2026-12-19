#!/usr/bin/env node
/**
 * Behaviour test for scripts/check-e2e-locators.mjs, the brittle-locator ratchet.
 * Each case runs the real script against a COPY of this repo's e2e specs (so the count
 * starts exactly at the committed BASELINE) with one planted change.
 *
 * Red when (sabotage-witnessed): a kind stops being detected (each planted kind must
 * fail on its own); the ratchet compares `>=` instead of `>` (the pristine copy fails);
 * assertion-only getByText is counted (the "not brittle" case fails).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/check-e2e-locators.mjs');

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-locators-'));
  mkdirSync(join(dir, 'frontend/react/scripts'), { recursive: true });
  cpSync(join(ROOT, 'frontend/react/scripts/gateBaseline.mjs'), join(dir, 'frontend/react/scripts/gateBaseline.mjs'));
  cpSync(join(ROOT, 'frontend/react/e2e'), join(dir, 'frontend/react/e2e'), {
    recursive: true, filter: (src) => !/-snapshots(\/|$)|\/(assets|fixtures)(\/|$)/.test(src),
  });
  return dir;
}
function run(dir, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const plant = (dir, body) => writeFileSync(join(dir, 'frontend/react/e2e/planted.spec.ts'),
  `import { test } from '@playwright/test';\ntest('planted', async ({ page }) => {\n${body}\n});\n`);

test('the committed specs hold the ratchet', () => {
  const dir = fixture();
  try {
    const r = run(dir);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ratchet holds/);
    assert.doesNotMatch(r.out, /lower BASELINE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [kind, line] of [
  ['class', "  await page.locator('.save-button').click();"],
  ['nth', "  await page.locator('ul > li:nth-child(2)').click();"],
  ['xpath', "  await page.locator('//div[@id=\"x\"]').click();"],
  ['text engine', "  await page.locator('text=Save').click();"],
  ['clicked raw text', "  await page.getByText('Save changes').click();"],
]) {
  test(`a planted ${kind} locator fails the ratchet`, () => {
    const dir = fixture();
    try {
      plant(dir, line);
      const r = run(dir);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /You ADDED 1/);
      assert.match(r.out, /planted\.spec\.ts:3/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('role, label, test-id and assertion-only text locators are not brittle', () => {
  const dir = fixture();
  try {
    plant(dir, [
      "  await page.getByRole('button', { name: 'Save' }).click();",
      "  await page.getByLabel('Email').fill('a@b.c');",
      "  await page.getByTestId('row').first().click();",
      "  await page.locator('[data-testid=\"x\"]').click();",
      "  await page.locator('main').click();",
      "  await expect(page.getByText('Saved')).toBeVisible();",
    ].join('\n'));
    const r = run(dir);
    assert.equal(r.code, 0, r.out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('removing a brittle locator passes and says to lower BASELINE', () => {
  const dir = fixture();
  try {
    const f = join(dir, 'frontend/react/e2e/api-keys.spec.ts');
    const src = readFileSync(f, 'utf8');
    const once = src.replace("locator('.mcp-key'", "getByTestId('mcp-key'");
    assert.notEqual(once, src, 'fixture drift: api-keys.spec.ts no longer has a .mcp-key locator; pick another');
    writeFileSync(f, once);
    const r = run(dir);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /down 1; lower BASELINE to \d+/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the baseline can be tightened from the environment, never loosened', () => {
  const dir = fixture();
  try {
    const base = Number(/const BASELINE = readGateBaseline\([^,]+, [^,]+, (\d+)\)/.exec(readFileSync(SCRIPT, 'utf8'))[1]);
    assert.equal(run(dir, { OPENWOP_E2E_LOCATOR_BASELINE: String(base - 1) }).code, 1);
    const loose = run(dir, { OPENWOP_E2E_LOCATOR_BASELINE: String(base + 10) });
    assert.equal(loose.code, 1);
    assert.match(loose.out, /may only TIGHTEN/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
