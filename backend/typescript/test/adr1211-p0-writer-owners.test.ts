/**
 * ADR 1211 P0 — every byte writer passes an owner (D1, D4).
 *
 *  - The type checker lists every writer (`owner` is required on `storeMediaAsset`
 *    and `mediaStorage.put`). This file pins the one exemption the type allows,
 *    `{ orgId: null, why: 'system:…' }`: the set of `system:` reasons in `src/` is
 *    fixed, so a new writer that opts out of an org is a reviewed change.
 *  - `ownerFromRun` (the AI outputs' owner) for a client-stamped run, a project run
 *    attributed through a project board card and through a project-fired schedule,
 *    a run with both (the project's org wins), and an unstamped run (the root).
 *  - D5.1, the reads: the media service's organization-only lookups, counted per file
 *    from the code. A feature reads an asset through `readAssetAs`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { getSetCookies } from './headerCookies.js';
import { ownerFromRun } from '../src/host/assetOwnerOfRun.js';

const SRC = join(__dirname, '..', 'src');

/** The reviewed set. Adding one means a writer whose bytes no org owns. */
const SYSTEM_REASONS = ['system:brand', 'system:test-seam'];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('ADR 1211 P0 — the system: owner set is pinned', () => {
  it('src/ names exactly the reviewed system: reasons', () => {
    const found = new Set<string>();
    for (const f of walk(SRC)) {
      for (const m of readFileSync(f, 'utf8').matchAll(/why:\s*'(system:[\w-]+)'/g)) found.add(m[1]!);
    }
    expect([...found].sort()).toEqual([...SYSTEM_REASONS].sort());
  });

  it('every storeMediaAsset / put call in src/ names an owner (non-vacuous: there are many)', () => {
    let calls = 0;
    for (const f of walk(SRC)) {
      const text = readFileSync(f, 'utf8');
      // Every local alias of `put` / `storeMediaAsset` (`put as putMediaBytes`,
      // `{ put: mediaPut }`): a hard-coded alias list missed runArtifactStore's.
      const aliases = [...text.matchAll(/\{[^}]*\b(?:put|storeMediaAsset)\s*(?:as|:)\s*(\w+)[^}]*\}\s*(?:from\s*|=\s*await import\()'[^']*(?:mediaStorage|inMemorySurfaces)\.js'/g)].map((a) => a[1]!);
      const names = ['storeMediaAsset', 'mediaStorage\\.put', ...aliases].join('|');
      for (const m of text.matchAll(new RegExp(`\\b(?:${names})\\(`, 'g'))) {
        const at = m.index!;
        if (/export async function\s*$/.test(text.slice(Math.max(0, at - 40), at))) continue; // the definition
        calls += 1;
        // The argument list, up to its first `);` — every writer passes `owner` there.
        const args = text.slice(at, text.indexOf(');', at));
        expect(args, `${f}: ${args.slice(0, 120)}`).toMatch(/\bowner\b/);
      }
    }
    expect(calls).toBeGreaterThan(30);
  });
});

// ── ownerFromRun, over real runs ─────────────────────────────────────────────

let server: http.Server;
let BASE = '';
let storage: Storage;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

function client() {
  let cookie = '';
  return async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    const text = res.status === 204 ? '' : await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
}

/** The media service's lookups that check the tenant or the organization, not the project. */
const ORG_ONLY = new Set([
  'getAsset', 'getAssetByIdForTenant', 'getAssetByServeToken', 'getAssetByServeTokenForTenant',
  'listAssets', 'listAssetsPage', 'listAssetsForTenant', 'autotagAsset',
  'updateAsset', 'markUsed', 'setGroundingFidelity', 'setAssetSizes', // write by id, and answer with the row
]);

/** The other exported functions of the media service that answer with an asset. */
const SAFE = new Set([
  'readAssetAs', 'selectAssets', 'assetReadFilter', 'listReadablePage', // take the reader (`selectAssets` is counted below)
  'viewAsset', 'stampGroundingIfAbsent', 'stampLikenessConsentIfAbsent', 'mergeAssetMetadataOnDedup', // take a row the caller already read
  'createAsset', // the caller's own new file
  'findAssetByContentHash', // only a file with the same owner as the one being stored
  'setAssetOwnerSubject', // checks both projects itself
  'readAssetForGrant', // the granted project's own file, else `readAssetAs` with no person (ADR 1099 D11)
  'exportMediaData', // the whole workspace's business export behind the admin-class portability route (host:billing:manage, ADR 0820 §7 / ADR 1227 P5): no person reads one file through it
]);

/**
 * How many times each file uses one of them. The number may only go down: a new use is
 * a file handed to someone who may not open its project. Use `readAssetAs`; for a list
 * use `filterReadableAssets`.
 *
 * `shown to nobody` — bookkeeping, seeds, erasure, and checks that answer no one.
 * `checked beside it` — the project check is in the same function.
 * `OPEN` — still checks the organization only. ADR 1211 D5.1 lists them.
 */
const ORG_ONLY_USES: Record<string, number> = {
  // shown to nobody
  'features/campaign-ops/collaboration/intake.ts': 1, // erasure of a supplier's details
  'features/campaign-orchestration/campaignService.ts': 1, // usage counts
  'features/campaign-orchestration/campaignShowcaseSeed.ts': 5, // demo data
  'features/creative-briefs/creativeBriefsService.ts': 1, // usage counts
  'features/documents/documentsService.ts': 1, // deletes a document's exports
  'host/demoMediaSeed.ts': 3, // demo data
  'host/systemSiteBlog.ts': 1, // the system site's own library
  // which photos a product has, by id and hash; `productShotSource` reads the bytes as the run's person
  'features/commerce/productMedia.ts': 1,
  // checked beside it
  'features/media/routes.ts': 5, // list, and the tag proposal, the smaller copies and two edits behind `getReadableAsset`
  'features/comments/commentsService.ts': 1, // an admin's delete passes; everyone else is asked
  'features/campaign-orchestration/routes.ts': 1, // the request for a review
  'features/campaign-orchestration/creativeReview.ts': 1, // reads the row the route has checked
  // the product check re-reads the catalog's photos and the render's own layers; the photos it
  // judges are OPEN (`productShotSource`, which hands a photo out, reads it as the run's person)
  'features/creative-briefs/fidelityService.ts': 5,
  'features/campaign-orchestration/variants/variantSetService.ts': 1, // a file the set already holds
  'features/creative-video/videoService.ts': 3, // which project the still and the video are in now, and the verdict on the video it just made
  // OPEN
  'features/kb/kbService.ts': 1,
  'features/media/feature.ts': 1, // a social post's image
  'host/adsAdapter.ts': 1,
  'host/artifactProjection.ts': 2,
  'host/creativePublishGate.ts': 2,
};

/**
 * How many times each FEATURE file reads a stored file by its token alone
 * (`resolveMediaAsset`: no tenant, organization or project check). May only go down: a
 * new read uses `readTokenAs`.
 */
const TOKEN_USES: Record<string, number> = {
  // media's own code, and rows it read through a checked lookup in the same function
  'features/media/imageGenRoutes.ts': 3,
  'features/media/mediaStorage.ts': 1,
  'features/media/surface.ts': 1,
  'features/creative-briefs/fidelityService.ts': 1,
  'features/slides/export/slidesExport.ts': 1, // `ownerIfCopyable` decides on each image
  'features/podcasts/podcastsAccess.ts': 1, // the ingest rule, stricter than `readTokenAs`
  'features/profiles/routes.ts': 1, // `passesOwnerScope` beside it: a profile has no organization
  // a published episode's audio, and a duration that goes only into the episode
  'features/podcasts/publicRoutes.ts': 2,
  'features/podcasts/routes.ts': 2,
  // the token's shape and tenant; `assertReadablePicks` asks about a new pick
  'features/publishing/publishingService.ts': 1,
  // the hash of an old photo that has none stored; the bytes go nowhere
  'features/commerce/productMedia.ts': 1,
  // meshes have no project
  'features/cad/bom.ts': 1,
  'features/cad/cadExport.ts': 1,
  // the brand's logo is set for the workspace; the other is a layer already read
  'features/creative-briefs/render/renderService.ts': 2,
  'features/campaign-orchestration/variants/variantSetService.ts': 1, // the hash of an old file that has none stored
  'features/creative-video/videoService.ts': 1,
  'features/entities/common.ts': 1, // is the check: a record has no organization for `readTokenAs`, so it asks `subjectReadsAsset`
  // OPEN
  'features/kb/kbService.ts': 1,
};

/** Each use of an organization-only lookup in one source text, and each `selectAssets`
 *  call without a reader. Found from the import, so a renamed import counts too. Passing
 *  one on (`export { getAsset } from`, `export * from`) counts: its users would not be seen. */
function orgOnlyUses(text: string, from = 'mediaService', only: ReadonlySet<string> = ORG_ONLY): { uses: number; unfiltered: number } {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  const fromMedia = (n: ts.Node | undefined): boolean => !!n && ts.isStringLiteral(n) && (n.text === `./${from}.js` || n.text.endsWith(`/${from}.js`));
  const importsMedia = (n: ts.Node | undefined): boolean =>
    !!n && ts.isAwaitExpression(n) && ts.isCallExpression(n.expression) && n.expression.expression.kind === ts.SyntaxKind.ImportKeyword && fromMedia(n.expression.arguments[0]);
  const local = new Map<string, string>();
  let whole = 0; // `import * as media` and `export * from` hide the names, so each counts as a use
  const names = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && fromMedia(n.moduleSpecifier)) {
      const b = n.importClause?.namedBindings;
      if (b && ts.isNamespaceImport(b)) whole += 1;
      if (b && ts.isNamedImports(b)) for (const e of b.elements) local.set(e.name.text, (e.propertyName ?? e.name).text);
    }
    if (ts.isExportDeclaration(n) && fromMedia(n.moduleSpecifier) && !n.isTypeOnly) {
      const c = n.exportClause;
      if (c && ts.isNamedExports(c)) whole += c.elements.filter((e) => !e.isTypeOnly && only.has((e.propertyName ?? e.name).text)).length;
      else whole += 1;
    }
    if (importsMedia(n)) {
      const d = n.parent;
      if (ts.isVariableDeclaration(d) && ts.isObjectBindingPattern(d.name)) {
        for (const e of d.name.elements) if (ts.isIdentifier(e.name)) local.set(e.name.text, e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName.text : e.name.text);
      } else whole += 1;
    }
    ts.forEachChild(n, names);
  };
  names(sf);
  let uses = whole;
  let unfiltered = 0;
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isObjectBindingPattern(n)) return;
    if (ts.isIdentifier(n) && only.has(local.get(n.text) ?? '') && !ts.isTypeQueryNode(n.parent)
      && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) uses += 1;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && local.get(n.expression.text) === 'selectAssets' && n.arguments.length < 4) unfiltered += 1;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { uses, unfiltered };
}

/** The exported functions of a media service source that answer with an asset, or whose
 *  answer has no written type. A type that holds an asset (a page, a selection) counts. */
function assetAnswers(text: string): string[] {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  const holders = new Set(['MediaAsset']);
  const holds = (n: ts.Node): boolean => {
    if (ts.isTypeReferenceNode(n) && !ts.isIndexedAccessTypeNode(n.parent) && holders.has(n.typeName.getText(sf))) return true;
    if (ts.isExpressionWithTypeArguments(n) && holders.has(n.expression.getText(sf))) return true;
    return ts.forEachChild(n, (c) => holds(c) || undefined) ?? false;
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const s of sf.statements) {
      if ((ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && !holders.has(s.name.text) && holds(s)) { holders.add(s.name.text); grew = true; }
    }
  }
  const out: string[] = [];
  const answer = (name: string, type: ts.TypeNode | undefined): void => { if (!type || holds(type)) out.push(name); };
  for (const s of sf.statements) {
    if (!ts.canHaveModifiers(s) || !ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(s) && s.name) answer(s.name.text, s.type);
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) answer(d.name.text, d.initializer.type ?? d.type);
      }
    }
  }
  return out;
}

describe('ADR 1211 D5.1 — a feature reads a media file as a person, not as an organization', () => {
  it('organization-only lookups are the pinned ones, and every selection names its reader', () => {
    const found: Record<string, number> = {};
    const unfiltered: string[] = [];
    for (const f of walk(SRC)) {
      const file = relative(SRC, f);
      const text = readFileSync(f, 'utf8');
      if (file === 'features/media/mediaService.ts' || !text.includes('mediaService.js')) continue;
      const got = orgOnlyUses(text);
      if (got.uses > 0) found[file] = got.uses;
      if (got.unfiltered > 0) unfiltered.push(file);
    }
    expect(unfiltered).toEqual([]);
    expect(found, 'A new lookup: read the file with `readAssetAs`. A removed one: lower the number here.').toEqual(ORG_ONLY_USES);
  }, 60_000); // parses every feature file: over 15 s on a loaded worker

  it('a feature reads a file by its token alone only where it is pinned', () => {
    const found: Record<string, number> = {};
    for (const f of walk(join(SRC, 'features'))) {
      const file = relative(SRC, f);
      if (file.includes('__tests__') || file === 'features/media/mediaService.ts') continue;
      const { uses } = orgOnlyUses(readFileSync(f, 'utf8'), 'inMemorySurfaces', new Set(['resolveMediaAsset']));
      if (uses > 0) found[file] = uses;
    }
    expect(found, 'A new read: use `readTokenAs`. A removed one: lower the number here.').toEqual(TOKEN_USES);
  }, 60_000); // parses every feature file: over 15 s on a loaded worker

  it('every media function that answers with an asset is listed as safe or organization-only', () => {
    const answers = assetAnswers(readFileSync(join(SRC, 'features/media/mediaService.ts'), 'utf8'));
    expect(answers.filter((n) => !SAFE.has(n) && !ORG_ONLY.has(n)), 'Does it check the project of the file? Then SAFE, with how. Otherwise ORG_ONLY, and count its users.').toEqual([]);
    expect([...SAFE].filter((n) => !answers.includes(n) || ORG_ONLY.has(n)), 'stale').toEqual([]);
    const probe = 'export interface MediaAsset { a: 1 } export interface Page { rows: MediaAsset[] } ';
    expect(assetAnswers(`${probe}export async function peek(): Promise<Page> { return x; }`)).toEqual(['peek']);
    expect(assetAnswers(`${probe}export const peek = async (): Promise<MediaAsset> => x;`)).toEqual(['peek']);
    expect(assetAnswers(`${probe}export function peek() { return x; }`)).toEqual(['peek']);
    expect(assetAnswers(`${probe}export function hash(a: MediaAsset): string { return x; } function inner(): MediaAsset { return x; }`)).toEqual([]);
  });

  it('the count sees a renamed import, a late import, a whole-module import and a re-export', () => {
    expect(orgOnlyUses("import { getAsset as g } from '../media/mediaService.js'; g(t, o, id);").uses).toBe(1);
    expect(orgOnlyUses("async function f() { const { listAssets: l } = await import('../media/mediaService.js'); return l(t, o); }").uses).toBe(1);
    expect(orgOnlyUses("import * as media from '../media/mediaService.js'; media.getAsset(t, o, id);").uses).toBe(1);
    expect(orgOnlyUses("import { readAssetAs } from '../media/mediaService.js'; readAssetAs(t, o, id, who);").uses).toBe(0);
    expect(orgOnlyUses("export { getAsset as g, readAssetAs } from '../media/mediaService.js';").uses).toBe(1);
    expect(orgOnlyUses("export * from '../media/mediaService.js';").uses).toBe(1);
    expect(orgOnlyUses("import { getAsset } from '../media/mediaService.js'; export { getAsset };").uses).toBe(1);
    expect(orgOnlyUses("export type { MediaAsset } from '../media/mediaService.js';").uses).toBe(0);
    expect(orgOnlyUses("import { getAsset } from './assetService.js'; getAsset(t, o, id);").uses).toBe(0);
    expect(orgOnlyUses("import { getAsset } from '../media/mediaService.js'; type Row = ReturnType<typeof getAsset>;").uses).toBe(0);
    expect(orgOnlyUses("import { selectAssets } from '../media/mediaService.js'; selectAssets(t, o, {});").unfiltered).toBe(1);
  });
});

describe('ADR 1211 P0 — ownerFromRun derives the owner from host-written attribution', () => {
  it('client stamp, project board card, project schedule, both, and none', async () => {
    const owner = client();
    expect((await owner('POST', '/host/openwop-app/test/login', { email: `adr1211-run-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const ws = (await owner<{ workspaceId: string }>('POST', '/host/openwop-app/workspaces', { name: `Runs-${n++}` })).body.workspaceId;
    expect((await owner('POST', `/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
    const orgA = (await owner<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client A' })).body.orgId;
    const orgB = (await owner<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client B' })).body.orgId;
    const created = await owner<{ id: string; boardId: string }>('POST', '/host/openwop-app/projects', { orgId: orgA, name: 'Film' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const project = created.body;

    const run = async (metadata?: Record<string, unknown>): Promise<string> => {
      const r = await owner<{ runId: string }>('POST', '/runs', { workflowId: 'conformance-noop', inputs: {} });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      const id = r.body.runId.slice(r.body.runId.lastIndexOf('/') + 1);
      if (metadata) {
        const row = await storage.getRun(id);
        await storage.updateRun(id, { metadata: { ...(row?.metadata ?? {}), ...metadata } });
      }
      return id;
    };
    const clientStamp = { 'openwop-app.campaignOps': { orgId: orgB } };

    expect(await ownerFromRun(ws, await run(clientStamp))).toEqual({ orgId: orgB });
    expect(await ownerFromRun(ws, await run({ kanban: { boardId: project.boardId } }))).toEqual({ orgId: orgA, ownerSubject: { kind: 'project', id: project.id } });
    expect(await ownerFromRun(ws, await run({ schedule: { ownerScope: `project:${project.id}` } }))).toEqual({ orgId: orgA, ownerSubject: { kind: 'project', id: project.id } });
    // Client B named, project in A: the project's org wins (D1's invariant).
    expect(await ownerFromRun(ws, await run({ ...clientStamp, schedule: { ownerScope: `project:${project.id}` } }))).toEqual({ orgId: orgA, ownerSubject: { kind: 'project', id: project.id } });
    expect(await ownerFromRun(ws, await run())).toEqual({ orgId: ws });
    // A run of another tenant, an absent run, and no run id: the root of the asking tenant.
    expect(await ownerFromRun('ws:someone-else', await run(clientStamp))).toEqual({ orgId: 'ws:someone-else' });
    expect(await ownerFromRun(ws, 'no-such-run')).toEqual({ orgId: ws });
    expect(await ownerFromRun(ws, undefined)).toEqual({ orgId: ws });
  });
});
