/**
 * ADR 1191 grade fix TDW-6 (2026-11-29) — `ORG_DELETE_OWN_CASCADE` is a hand-kept
 * list of the collections `deleteOrg` deletes from itself. Data Health's
 * org-subscriber diff reads it as the truth, so a drift (a new `X.delete(` in
 * `deleteOrg` without the list, or the list naming a collection the code no
 * longer deletes) would make that diff lie.
 *
 * Two pins:
 *  1. SOURCE ratchet: the collections `deleteOrg`'s body calls `.delete(` on
 *     (resolved through their `new DurableCollection<…>('<ns>'` declarations,
 *     the org row itself excluded) are exactly the list.
 *  2. BEHAVIOUR: seed one row in each listed collection for an org, delete the
 *     org, and each listed collection holds no row for it.
 *
 * Red when: either side changes without the other (1), or `deleteOrg` stops
 * deleting from a listed collection (2).
 *
 * Written while a peer's merge train held the shared heavy slot: NOT YET RUN.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  ORG_DELETE_OWN_CASCADE, createCustomRole, createGroup, createMember, createOrg, createTeam, deleteOrg,
} from '../src/host/accessControlService.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'host', 'accessControlService.ts');

/** The body of `export async function deleteOrg(` up to its closing brace at column 0. */
function deleteOrgBody(text: string): string {
  const start = text.indexOf('export async function deleteOrg(');
  if (start < 0) throw new Error('deleteOrg not found');
  const end = text.indexOf('\n}\n', start);
  return text.slice(start, end);
}

describe('ADR 1191 TDW-6 — ORG_DELETE_OWN_CASCADE matches what deleteOrg deletes', () => {
  it('1. the source: every `<collection>.delete(` in deleteOrg is listed, and nothing else is', () => {
    const text = readFileSync(SRC, 'utf8');
    const ns = new Map<string, string>();
    for (const m of text.matchAll(/const (\w+) = new DurableCollection<[^>]*>\(\s*'([^']+)'/g)) ns.set(m[1]!, m[2]!);
    const deleted = new Set<string>();
    for (const m of deleteOrgBody(text).matchAll(/\b(\w+)\.delete\(/g)) {
      const name = ns.get(m[1]!);
      if (name !== undefined && name !== 'access-orgs') deleted.add(name);
    }
    // Non-vacuous: the four access-control collections.
    expect(deleted.size).toBeGreaterThanOrEqual(4);
    expect([...deleted].sort()).toEqual([...ORG_DELETE_OWN_CASCADE].sort());
  });

  describe('2. behaviour', () => {
    let s: Storage;
    beforeAll(async () => { s = await openStorage('memory://'); initHostExtPersistence(s); });
    afterAll(async () => { __resetHostExtPersistence(); await s.close(); });

    it('after deleteOrg, no listed collection holds a row for the org', async () => {
      const tenantId = 'tenant-tdw6';
      const org = await createOrg({ tenantId, createdBy: 'u', name: 'TDW-6' });
      const team = await createTeam({ orgId: org.orgId, tenantId, name: 'team' });
      const member = await createMember({ orgId: org.orgId, tenantId, displayName: 'm', teamIds: [team.teamId] });
      await createGroup({ orgId: org.orgId, tenantId, name: 'g', memberIds: [member.memberId] });
      await createCustomRole({ orgId: org.orgId, tenantId, name: 'r', scopes: [] });
      const rowsFor = async (collection: string): Promise<number> =>
        (await s.kvList(`hostext:${collection}:`)).filter((x) => x.value.includes(JSON.stringify(org.orgId))).length;
      for (const c of ORG_DELETE_OWN_CASCADE) expect(await rowsFor(c), `${c} seeded`).toBeGreaterThan(0);
      expect((await deleteOrg(org.orgId)).org).toBe(true);
      for (const c of ORG_DELETE_OWN_CASCADE) expect(await rowsFor(c), `${c} after deleteOrg`).toBe(0);
    });
  });
});
