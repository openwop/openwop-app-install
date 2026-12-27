/**
 * ADR 0643 R3 review — the two Blockers against the KBC-1 subject gate, ported
 * from the reviewer's scratch witnesses as BORN-RED legs on the booted app (the
 * project access resolver is registered at boot, so a subject-bound collection is
 * only really bound here).
 *
 * BLOCKER 1 — `eraseSubjectKb` vs a project/notebook-BOUND collection. KBC-1 made
 * an omitted caller `{ subject: undefined }`, `filterReadable` refused every bound
 * row, and the ADR 0464 eraser SKIPPED the bound corpus and reported
 * `{ documentsDeleted: 0 }` as a complete-looking erasure. `kb-erasure-retention.
 * test.ts` had zero `boundSubject` fixtures, which is why it stayed green. Pinned:
 * the unbound CONTROL (1 deleted) and the BOUND case (1 deleted, the document gone,
 * the `createdBy` attribution scrubbed), on `eraseSubjectKb` AND through the real
 * ADR 0464 fan-out (`eraseSubject`), which must count NO failure. Sabotage: revert
 * the eraser's two `PREAUTHORIZED_CALLER`s ⇒ the bound leg is red at
 * `documentsDeleted`.
 *
 * BLOCKER 2 — `PREAUTHORIZED_CALLER` sat on user-driven BIND/CREATE lanes, so a
 * non-member laundered a bound corpus through them: `getCollection` refused the
 * intruder, the bind did not ask, and the use lanes (pre-authorized BY the
 * binding) then served the private titles and chunk text. Pinned per door, each
 * with a MEMBER positive control so the refusal is proven to be membership-based
 * (the intruder is an org VIEWER: per ADR 0054 D5 `workspace:write` in the org is
 * READ on every project in it, so a writer is not the principal the gate refuses):
 *   - agent-knowledge `bindCollection` (+ the two HTTP reads re-resolve the READER);
 *   - profile-memory `bindCollection`;
 *   - sharing `createLink` (the mint gate);
 *   - comments `createComment` (the target validator);
 *   - knowledge-sync: the runner re-resolves every pass AS THE CONNECTION OWNER
 *     (`kb-lifecycle-silent-lanes.test.ts` carries the runner leg — it needs the
 *     fetch mocks that file already sets up).
 * Sabotage: resolve any one door `PREAUTHORIZED_CALLER` again ⇒ its leg is red.
 *
 * ADR 1285 (Campaign Studio KNO-13) — the same file holds the ROLE restriction and the
 * BRAND scope, which ride the same gates (`readGate.ts`): a restricted document or
 * collection is absent from every read (list, by-id, search, rag, the tenant-wide
 * retrieve) for a member without the role and for a caller with no person (a run with
 * no acting user, `PREAUTHORIZED_CALLER`), present for the role holder and for owners;
 * by-id writes answer the same 404; a brand's retrieval ranks that brand's documents
 * and untagged ones; the access and brand routes validate, need their scopes, and
 * write the audit chain.
 *
 * SABOTAGE-WITNESSED (/grade-tests wave 6): every door above, the eraser listing, the
 * dispatch call site + mechanism, the profile-PUT 400 arm and its keep-the-binding
 * merge, and the memory-writable reader were each broken once and went red.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { PREAUTHORIZED_CALLER } from '../src/host/subjectAccess.js';
/** Issue 6109 — a comments read as an org member (internal threads included). */
const MEMBER_READ = { ...PREAUTHORIZED_CALLER, audience: 'member' as const };
import { eraseSubject } from '../src/host/subjectErasure.js';
import { getAgentProfile, upsertAgentProfile } from '../src/host/agentProfileService.js';
import { createRosterEntry } from '../src/host/rosterService.js';
import { buildAgentKnowledgeSurface } from '../src/features/agent-knowledge/surface.js';
import { addProjectMember, createProject, setProjectVisibility, projectSubject } from '../src/features/projects/projectsService.js';
import { createCollection, documentPassage, eraseSubjectKb, getCollection, getDocument, ingestDocument, listCollections, listDocuments, ragQuery, searchDetailed, tenantRetrieve } from '../src/features/kb/kbService.js';
import { createCustomRole } from '../src/host/accessControlService.js';
import { createBrand } from '../src/features/brand/brandService.js';
import { listChain } from '../src/host/auditChainService.js';
import { bindCollection as bindToAgent, getAgentKnowledge, retrieveForAgent } from '../src/features/agent-knowledge/service.js';
import { bindCollection as bindToProfile, getProfileKnowledge } from '../src/features/profile-memory/profileKnowledgeService.js';
import { createLink } from '../src/features/sharing/sharingService.js';
import { createComment, listThread, getComment, updateComment, deleteComment, deleteSubjectComments } from '../src/features/comments/commentsService.js';

let BASE = '';
let server: http.Server;
let n = 0;

/** The response fields this file reads — typed, so no read is an untyped `any`. */
interface ApiError { requiredScope?: string; field?: string }
interface ApiBody { user?: { userId: string }; orgId?: string; collections?: unknown[]; details?: ApiError; error?: { details?: ApiError } }
interface Res<T = ApiBody | undefined> { status: number; body: T }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as Headers & { getSetCookie?: () => string[] };
    const single = res.headers.get('set-cookie');
    const setCookies: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : single ? [single] : [];
    for (const sc of setCookies) { const m = /(__session=[^;]+)/.exec(sc); if (m) cookie = m[1]!; }
    return { status: res.status, body: res.status === 204 ? undefined : ((await res.json().catch(() => undefined)) as ApiBody | undefined) };
  };
  return { post: (p: string, b?: unknown) => call('POST', p, b), put: (p: string, b?: unknown) => call('PUT', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b), del: (p: string) => call('DELETE', p), get: (p: string) => call('GET', p) };
}
type Client = ReturnType<typeof client>;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  delete process.env.OPENWOP_TEST_AUTH_ENABLED;
});

/** A tenant with a real org, a PRIVATE project whose only member is `member`, and a
 *  collection BOUND to that project holding one distinctive document. `intruder` is
 *  a second real user of the same tenant + org (workspace:write) who is NOT a
 *  project member — exactly the principal KBC-1 exists to refuse. */
async function boundFixture(): Promise<{ tenantId: string; orgId: string; collectionId: string; member: string; intruder: string; projectId: string; ownerClient: Client; intruderClient: Client }> {
  const owner = client();
  const tenantId = `org:kb-doors-${Date.now()}-${n++}`;
  const login = await owner.post('/host/openwop-app/test/login', { email: `member-${n++}@acme.test`, tenantId });
  expect(login.status, JSON.stringify(login.body)).toBe(201);
  const member = login.body?.user?.userId as string;
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body?.orgId as string;
  const other = client();
  const login2 = await other.post('/host/openwop-app/test/login', { email: `intruder-${n++}@acme.test`, tenantId });
  expect(login2.status).toBe(201);
  const intruder = login2.body?.user?.userId as string;
  // A VIEWER, deliberately: ADR 0054 D5 makes WRITE org-scoped authority ("membership
  // never grants write" — and `workspace:write` in the org READS every project in it,
  // private ones included). Only READ has the membership dimension the gate enforces,
  // so the principal KBC-1 refuses is an org reader who is not a project member.
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'Intruder', subject: intruder, roles: ['viewer'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);

  const project = await createProject(tenantId, orgId, { name: 'Private project' });
  await addProjectMember(tenantId, project.id, `user:${member}`, 'contributor');
  await setProjectVisibility(tenantId, project.id, 'private');
  const col = await createCollection(tenantId, orgId, member, { name: 'private project corpus' }, { boundSubject: projectSubject(project.id) });
  await ingestDocument(tenantId, orgId, member, col.collectionId, { title: 'Secret roadmap', text: 'The acme merger closes in Q4 and the codename is bluebird.' }, {}, PREAUTHORIZED_CALLER);
  // The gate itself holds for the intruder and opens for the member — the premise.
  expect(await getCollection(tenantId, orgId, col.collectionId, { subject: intruder })).toBeNull();
  expect(await getCollection(tenantId, orgId, col.collectionId, { subject: member })).not.toBeNull();
  return { tenantId, orgId, collectionId: col.collectionId, member, intruder, projectId: project.id, ownerClient: owner, intruderClient: other };
}

const PROFILE_BODY = { roleKey: 'kb-agent', autonomy: { specLevel: 'recommend' }, capabilities: ['knowledge'] };

describe('BLOCKER 1 — the ADR 0464 eraser reaches a BOUND collection', () => {
  it('control: an UNBOUND collection is erased (documentsDeleted 1)', async () => {
    const tenantId = `org:kb-erase-ctl-${Date.now()}-${n++}`;
    const col = await createCollection(tenantId, 'org1', 'victim', { name: 'plain' });
    await ingestDocument(tenantId, 'org1', 'victim', col.collectionId, { title: 'profile', text: 'hello world text' }, { documentId: 'profile:victim' }, PREAUTHORIZED_CALLER);
    const r = await eraseSubjectKb(tenantId, 'victim');
    expect(r.documentsDeleted).toBe(1);
    expect(r.attributionsAnonymized).toBeGreaterThanOrEqual(1);
  });

  it('a project-BOUND collection: the subject-keyed document is deleted and the attribution scrubbed (this was 0 / survived / still the victim)', async () => {
    const { tenantId, orgId, collectionId, member } = await boundFixture();
    await ingestDocument(tenantId, orgId, member, collectionId, { title: 'profile', text: 'the member dossier' }, { documentId: `profile:${member}` }, PREAUTHORIZED_CALLER);
    expect(await getDocument(tenantId, orgId, collectionId, `profile:${member}`, PREAUTHORIZED_CALLER), 'non-vacuity').not.toBeNull();

    const r = await eraseSubjectKb(tenantId, member);
    expect(r.documentsDeleted, 'the eraser must REACH the bound corpus — a skipped collection reported as success is the ADR 0464 failure its docblock forbids').toBe(1);
    expect(await getDocument(tenantId, orgId, collectionId, `profile:${member}`, PREAUTHORIZED_CALLER)).toBeNull();
    const c = await getCollection(tenantId, orgId, collectionId, PREAUTHORIZED_CALLER);
    expect(c!.createdBy, 'the collection attribution inside the bound corpus is scrubbed too').not.toBe(member);
    expect(r.attributionsAnonymized).toBeGreaterThanOrEqual(1);
  });

  it('through the real ADR 0464 fan-out (`eraseSubject`): NO eraser failure, and the bound corpus no longer holds the subject', async () => {
    const { tenantId, orgId, collectionId, member } = await boundFixture();
    await ingestDocument(tenantId, orgId, member, collectionId, { title: 'profile', text: 'the member dossier' }, { documentId: `profile:${member}` }, PREAUTHORIZED_CALLER);
    const result = await eraseSubject(tenantId, member);
    expect(result.failed, `erasers failed: ${JSON.stringify(result.failedFeatures)}`).toBe(0);
    expect(await getDocument(tenantId, orgId, collectionId, `profile:${member}`, PREAUTHORIZED_CALLER)).toBeNull();
    expect((await listCollections(tenantId, orgId, PREAUTHORIZED_CALLER)).find((c) => c.collectionId === collectionId)!.createdBy).not.toBe(member);
  });
});

describe('BLOCKER 2 — the doors that turn a user-supplied collectionId into a grant resolve the REAL principal', () => {
  it('agent-knowledge: the intruder cannot bind a bound corpus (404); the member can; the HTTP reads re-resolve the READER', async () => {
    const { tenantId, collectionId, member, intruder } = await boundFixture();
    const agentId = `agent-doors-${n++}`;
    await upsertAgentProfile(tenantId, agentId, { roleKey: 'kb-agent', autonomy: { level: 'review', specLevel: 'recommend' }, capabilities: ['knowledge'] });

    await expect(bindToAgent(tenantId, agentId, collectionId, { subject: intruder }, 'preauthorized'), 'the bind door must not ask less than the read door').rejects.toMatchObject({ httpStatus: 404 });
    const afterRefusal = await getAgentKnowledge(tenantId, agentId, PREAUTHORIZED_CALLER);
    expect(afterRefusal.collections, 'a refused bind must leave NO grant behind').toEqual([]);

    // Positive control — the refusal is membership-based, not "binding is broken".
    await bindToAgent(tenantId, agentId, collectionId, { subject: member }, 'preauthorized');
    const memberView = await getAgentKnowledge(tenantId, agentId, { subject: member });
    expect(memberView.collections.flatMap((c) => c.documents.map((d) => d.title))).toEqual(['Secret roadmap']);
    const memberRetrieve = await retrieveForAgent(tenantId, agentId, 'acme merger codename', { subject: member });
    expect(memberRetrieve.hasResults).toBe(true);

    // The same binding, read by a NON-member over HTTP-shaped reads: nothing.
    const intruderView = await getAgentKnowledge(tenantId, agentId, { subject: intruder });
    expect(intruderView.collections, 'a bound corpus the reader may not read is not projected (no titles, no counts)').toEqual([]);
    const intruderRetrieve = await retrieveForAgent(tenantId, agentId, 'acme merger codename', { subject: intruder });
    expect(intruderRetrieve.chunks, 'no chunk text either').toEqual([]);
    // …and the intruder's read did not PRUNE the member's binding (existence ≠ visibility).
    expect((await getAgentKnowledge(tenantId, agentId, { subject: member })).collections).toHaveLength(1);
  });

  it('ADR 0979 D3 (AGKM-10): the workflow retrieve node reads as the run\'s actor — the member\'s run is served, the intruder\'s run and an actorless run are not', async () => {
    const { tenantId, collectionId, member, intruder } = await boundFixture();
    const agentId = `agent-node-${n++}`;
    await upsertAgentProfile(tenantId, agentId, { roleKey: 'kb-agent', autonomy: { level: 'review', specLevel: 'recommend' }, capabilities: ['knowledge'] });
    await bindToAgent(tenantId, agentId, collectionId, { subject: member }, 'preauthorized');
    const node = async (scope: { actingUserId?: string; orgScopeSubject?: string }): Promise<{ hasResults: boolean; chunks: unknown[] }> =>
      (await buildAgentKnowledgeSurface({ tenantId, runId: `run:node-${n++}`, ...scope }).retrieve!({ agentId, query: 'acme merger codename' })) as { hasResults: boolean; chunks: unknown[] };
    // Positive control first: the binding is live and searchable from a run.
    expect((await node({ actingUserId: member })).hasResults, 'the member\'s run reads the corpus').toBe(true);
    // Before ADR 0979 both of these read the project corpus pre-authorized.
    expect((await node({ actingUserId: intruder })).chunks, 'a non-member\'s run gets no chunk text').toEqual([]);
    expect((await node({})).chunks, 'an actorless run gets no subject-bound corpus').toEqual([]);
    expect((await node({ orgScopeSubject: member })).chunks, 'the causing member is an org floor, never a subject that grants').toEqual([]);
  });

  // KNO-06 (ADR 1286) — the passage a citation opens is read through the same gate as
  // the document: an org reader who is not a project member gets nothing.
  it('passages: the intruder cannot read a passage of a bound corpus; the member can', async () => {
    const f = await boundFixture();
    const doc = await ingestDocument(f.tenantId, f.orgId, f.member, f.collectionId, { title: 'Plan', text: 'The codename is bluebird.' }, {}, PREAUTHORIZED_CALLER);
    expect(await documentPassage(f.tenantId, f.orgId, f.collectionId, doc.documentId, 0, { subject: f.intruder })).toBeNull();
    expect((await documentPassage(f.tenantId, f.orgId, f.collectionId, doc.documentId, 0, { subject: f.member }))?.text).toBe('The codename is bluebird.');
  });

  it('profile-memory: the intruder cannot bind a bound corpus to their own profile (404); the member can, and reads it as themselves', async () => {
    const { tenantId, collectionId, member, intruder } = await boundFixture();
    await expect(bindToProfile(tenantId, intruder, collectionId)).rejects.toMatchObject({ httpStatus: 404 });
    expect((await getProfileKnowledge(tenantId, intruder)).collections).toEqual([]);
    await bindToProfile(tenantId, member, collectionId);
    const view = await getProfileKnowledge(tenantId, member);
    expect(view.collections.map((c) => c.collectionId)).toEqual([collectionId]);
    expect(view.collections[0]!.documents.map((d) => d.title)).toEqual(['Secret roadmap']);
  });

  it('sharing: the intruder cannot MINT a public link to a bound corpus (404); the member can', async () => {
    const { tenantId, orgId, collectionId, member, intruder } = await boundFixture();
    await expect(createLink(tenantId, orgId, intruder, { resourceType: 'kb_collection', resourceId: collectionId })).rejects.toMatchObject({ httpStatus: 404 });
    const link = await createLink(tenantId, orgId, member, { resourceType: 'kb_collection', resourceId: collectionId });
    expect(link.token).toBeTruthy();
  });

  it('comments: the intruder cannot open a thread on a bound corpus (404 — no name in a thread title); the member can', async () => {
    const { tenantId, orgId, collectionId, member, intruder } = await boundFixture();
    await expect(createComment({ tenantId, orgId, resourceType: 'kb_collection', resourceId: collectionId, body: 'probe', authorId: intruder , caller: { subject: intruder }})).rejects.toMatchObject({ httpStatus: 404 });
    const { notify } = await createComment({ tenantId, orgId, resourceType: 'kb_collection', resourceId: collectionId, body: 'hello', authorId: member , caller: { subject: member }});
    expect(notify.resourceTitle).toBe('private project corpus');
  });

  /**
   * ADR 0659 D1 — the READ half of the same gate. Born red on `d7bdabf9f`: every leg
   * below returned the member's thread to the intruder, because `listThread` /
   * `getComment` took no caller at all and never resolved the target. The write leg
   * above was closed by ADR 0643 R3 and passed throughout — which is exactly why the
   * read half survived: a gate on the CREATION lane is not a gate on the USE lane.
   */
  it('comments READ: the intruder cannot list, edit or delete a bound corpus\'s thread; the member can', async () => {
    const { tenantId, orgId, collectionId, member, intruder } = await boundFixture();
    const { comment } = await createComment({
      tenantId, orgId, resourceType: 'kb_collection', resourceId: collectionId,
      body: 'a private review note', authorId: member, caller: { subject: member },
    });

    // --- too open: the intruder sees nothing, through every by-id lane too.
    expect(await listThread(tenantId, orgId, 'kb_collection', collectionId, { subject: intruder, audience: 'member' })).toBeNull();
    expect(await getComment(tenantId, orgId, comment.commentId, { subject: intruder, audience: 'member' })).toBeNull();
    expect(await updateComment(tenantId, orgId, comment.commentId, { id: intruder }, { status: 'resolved' }, { subject: intruder })).toBeNull();
    expect(await deleteComment(tenantId, orgId, comment.commentId, { userId: intruder, isAdmin: false }, { subject: intruder })).toBe(false);

    // No oracle: a comment the intruder cannot see and a comment that does not exist
    // answer IDENTICALLY. Before D1's ordering rule, `updateComment` threw 403 here
    // ("exists, not yours") and a ghost id returned null — a usable existence probe.
    expect(await getComment(tenantId, orgId, 'cmt:does-not-exist', { subject: intruder, audience: 'member' })).toBeNull();
    expect(await updateComment(tenantId, orgId, 'cmt:does-not-exist', { id: intruder }, { status: 'resolved' }, { subject: intruder })).toBeNull();

    // --- too closed (the CMWF-2 direction): the bound MEMBER still works.
    expect((await listThread(tenantId, orgId, 'kb_collection', collectionId, { subject: member, audience: 'member' }))?.length).toBe(1);
    expect(await getComment(tenantId, orgId, comment.commentId, { subject: member, audience: 'member' })).not.toBeNull();

    // --- moderation: an org admin who is NOT a project member keeps the delete.
    expect(await deleteComment(tenantId, orgId, comment.commentId, { userId: 'someone-else', isAdmin: true }, MEMBER_READ)).toBe(true);
  });

  /**
   * ADR 0659 D1, the too-CLOSED direction that `CMWF-2` names: a workflow run acts with
   * its INITIATOR's visibility and is ATTRIBUTED to the agent. Born red — `createComment`
   * used to hand the subject gate `authorId`, so `agent:<runId>` (never a bound member)
   * was refused on every bound corpus and the run was told `not_found`, which was false.
   */
  it('comments: an agent-authored comment on a bound corpus succeeds for a bound initiator and is attributed to the agent', async () => {
    const { tenantId, orgId, collectionId, member, intruder } = await boundFixture();
    const agent = 'agent:run-0659';

    const { comment } = await createComment({
      tenantId, orgId, resourceType: 'kb_collection', resourceId: collectionId,
      body: 'agent review', authorId: agent, caller: { subject: member }, onBehalfOf: member,
    });
    expect(comment.authorId, 'provenance stays the agent').toBe(agent);
    expect(comment.onBehalfOf, 'and the principal it acted for is recorded (D10)').toBe(member);

    // The same run started by a NON-member is still refused — the caller decides.
    await expect(createComment({
      tenantId, orgId, resourceType: 'kb_collection', resourceId: collectionId,
      body: 'agent review', authorId: agent, caller: { subject: intruder }, onBehalfOf: intruder,
    })).rejects.toMatchObject({ httpStatus: 404 });

    // …and so is a run with no acting user at all (a schedule / inbound webhook).
    await expect(createComment({
      tenantId, orgId, resourceType: 'kb_collection', resourceId: collectionId,
      body: 'agent review', authorId: agent, caller: { subject: undefined },
    })).rejects.toMatchObject({ httpStatus: 404 });

    // D10 — the initiator's erasure reaches the agent-authored row.
    expect(await deleteSubjectComments(tenantId, member)).toBe(1);
  });
});

describe('ADR 0643 R4 review — the SEVENTH bind door and the two missed reads', () => {
  it('Blocker 1: PUT /agents/:id/profile with knowledge.collectionIds is REFUSED (400); the run/chat lane then serves nothing; a PUT without it keeps the curator\'s binding', async () => {
    const { tenantId, collectionId, member, intruderClient, ownerClient } = await boundFixture();
    const roster = await createRosterEntry({ tenantId, persona: 'Door probe', agentRef: { agentId: 'agent:door-probe' }, roleKey: 'kb-agent' });
    const agentId = roster.rosterId;
    await upsertAgentProfile(tenantId, agentId, { roleKey: 'kb-agent', autonomy: { level: 'review', specLevel: 'recommend' }, capabilities: ['knowledge'] });
    // The intruder is a tenant member (an org VIEWER) — exactly what `requireOwnedAgent`
    // alone admitted. The write would have bypassed `bindCollection`'s principal check
    // AND `BINDING_CAP`, and the run lane reads the binding pre-authorized.
    const put = await intruderClient.put(`/host/openwop-app/agents/${encodeURIComponent(agentId)}/profile`, { ...PROFILE_BODY, knowledge: { collectionIds: [collectionId] } });
    // ADR 0775 D1 — the profile PUT now requires `workspace:write` FIRST, so this
    // org VIEWER is refused (403) before the ADR 0643 collectionIds check (400)
    // is reached. Either refusal closes the door; what this test pins is below:
    // no grant lands and the use lanes serve nothing.
    expect(put.status, JSON.stringify(put.body)).toBe(403);
    expect(put.body?.details?.requiredScope ?? put.body?.error?.details?.requiredScope).toBe('workspace:write');
    expect((await getAgentProfile(tenantId, agentId))?.knowledge?.collectionIds ?? [], 'no grant landed').toEqual([]);
    // The use lanes that a laundered binding would have fed: nothing.
    const run = await retrieveForAgent(tenantId, agentId, 'acme merger codename');
    expect(run.chunks).toEqual([]);
    const surface = buildAgentKnowledgeSurface({ tenantId, runId: 'run:door-probe' });
    const out = await surface.retrieve!({ agentId, query: 'acme merger codename' }) as { hasResults: boolean };
    expect(out.hasResults).toBe(false);

    // ADR 0643 R4 — the 400 arm itself. The intruder above is stopped at ADR 0775's 403
    // first, so this leg uses a caller who HOLDS workspace:write: even an authorized
    // profile writer may not set `knowledge.collectionIds` here (bindings go through the
    // curator, which authorizes each collection).
    const own = await ownerClient.put(`/host/openwop-app/agents/${encodeURIComponent(agentId)}/profile`, { ...PROFILE_BODY, knowledge: { collectionIds: [collectionId] } });
    expect(own.status, JSON.stringify(own.body)).toBe(400);
    expect(own.body?.details?.field ?? own.body?.error?.details?.field).toBe('knowledge.collectionIds');
    expect((await getAgentProfile(tenantId, agentId))?.knowledge?.collectionIds ?? [], 'the refused writer landed no grant').toEqual([]);

    // Corollary — the curator's binding SURVIVES an ordinary profile save that carries
    // `knowledge` without `collectionIds` (that save used to wipe the array).
    await bindToAgent(tenantId, agentId, collectionId, { subject: member }, 'preauthorized');
    const save = await ownerClient.put(`/host/openwop-app/agents/${encodeURIComponent(agentId)}/profile`, { ...PROFILE_BODY, knowledge: { memoryWritable: true } });
    expect(save.status, JSON.stringify(save.body)).toBe(200);
    expect((await getAgentProfile(tenantId, agentId))?.knowledge?.collectionIds).toEqual([collectionId]);
    expect((await getAgentProfile(tenantId, agentId))?.knowledge?.memoryWritable).toBe(true);
  });

  it('Blocker 2: PUT …/memory-writable and POST …/notes re-resolve the READER — a writer in org A who is a viewer in org B sees none of org B\'s private titles', async () => {
    const { tenantId, collectionId, member, intruder, intruderClient, ownerClient } = await boundFixture();
    // The intruder is an EDITOR in a second org A ⇒ tenant-level `workspace:write` (the
    // union across orgs), which is all these two routes gate on; in org B (the project's)
    // they are a viewer. This two-org shape is also what exposed the routes' local
    // `requireTenantScope` as a FIRST-MATCH rather than a union (fixed in the same fold):
    // the leg was ~50% 403 before, deterministically 200 now.
    const orgA = await ownerClient.post('/host/openwop-app/orgs', { name: 'Other Org' });
    expect(orgA.status, JSON.stringify(orgA.body)).toBe(201);
    const addA = await ownerClient.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgA.body?.orgId as string)}/members`, { displayName: 'Intruder', subject: intruder, roles: ['editor'] });
    expect(addA.status, JSON.stringify(addA.body)).toBe(201);
    const roster = await createRosterEntry({ tenantId, persona: 'Read probe', agentRef: { agentId: 'agent:read-probe' }, roleKey: 'kb-agent' });
    const agentId = roster.rosterId;
    await upsertAgentProfile(tenantId, agentId, { roleKey: 'kb-agent', autonomy: { level: 'review', specLevel: 'recommend' }, capabilities: ['knowledge'] });
    await bindToAgent(tenantId, agentId, collectionId, { subject: member }, 'preauthorized');
    expect((await getAgentKnowledge(tenantId, agentId, { subject: member })).collections.flatMap((c) => c.documents.map((d) => d.title)), 'non-vacuity: the member sees the title').toEqual(['Secret roadmap']);

    const mw = await intruderClient.put(`/host/openwop-app/agents/${encodeURIComponent(agentId)}/knowledge/memory-writable`, { writable: true });
    expect(mw.status, JSON.stringify(mw.body)).toBe(200);
    expect(JSON.stringify(mw.body), 'the response body must not carry a corpus the caller cannot read').not.toContain('Secret roadmap');
    expect(mw.body?.collections).toEqual([]);
    const note = await intruderClient.post(`/host/openwop-app/agents/${encodeURIComponent(agentId)}/knowledge/notes`, { content: 'probe note' });
    // A 403 from the agent-policy gate is acceptable (the note lane is policy-gated); a
    // 201 must not leak. Either way the body carries no private title.
    expect([201, 403]).toContain(note.status);
    expect(JSON.stringify(note.body ?? {})).not.toContain('Secret roadmap');
    // …and neither read PRUNED the member's binding.
    expect((await getAgentProfile(tenantId, agentId))?.knowledge?.collectionIds).toEqual([collectionId]);
  });
});

/**
 * ADR 0664 D6 — the FIFTH HTTP door.
 *
 * ADR 0643 R3 left `PREAUTHORIZED_CALLER` on lanes where no principal exists, and
 * re-resolves the reader "wherever a principal exists". Four `agent-knowledge/routes.ts`
 * reads do that. `routes/agents.ts:327` — agent dispatch — also HAS a principal
 * (`req.userId`, used for the borrowed-recall gate 17 lines below) and passed none, on a
 * different router, which is how the count in `surface.ts`'s docblock stayed at "four".
 *
 * Born red: before D6 the intruder's dispatch composed the bound corpus verbatim.
 */
describe('ADR 0664 D6 — the agent-dispatch lane re-resolves the reader', () => {
  it('a non-member gets NO chunks from a bound corpus; the bound member still does', async () => {
    const { tenantId, collectionId, member, intruder } = await boundFixture();
    const roster = await createRosterEntry({ tenantId, persona: 'Dispatch probe', agentRef: { agentId: 'agent:dispatch-probe' }, roleKey: 'kb-agent' });
    const agentId = roster.rosterId;
    await upsertAgentProfile(tenantId, agentId, { roleKey: 'kb-agent', autonomy: { level: 'review', specLevel: 'recommend' }, capabilities: ['knowledge'] });
    await bindToAgent(tenantId, agentId, collectionId, { subject: member }, 'preauthorized');

    const { resolveAgentKnowledgeRetrieve } = await import('../src/host/agentKnowledgeComposition.js');
    const { createAgentMemoryPort } = await import('../src/host/agentMemoryAdapter.js');
    const memory = createAgentMemoryPort(tenantId);

    // Non-vacuity FIRST: the bound member really does retrieve the corpus, so a later
    // empty result means "refused", not "nothing was ever there".
    const asMember = await resolveAgentKnowledgeRetrieve(tenantId, agentId, memory, undefined, { subject: member });
    const memberChunks = asMember ? await asMember('roadmap') : [];
    expect(memberChunks.length, 'non-vacuity: the bound member retrieves').toBeGreaterThan(0);
    expect(JSON.stringify(memberChunks)).toContain('bluebird');

    // The door itself.
    const asIntruder = await resolveAgentKnowledgeRetrieve(tenantId, agentId, memory, undefined, { subject: intruder });
    const intruderChunks = asIntruder ? await asIntruder('roadmap') : [];
    expect(JSON.stringify(intruderChunks), 'a non-member must not receive the private corpus').not.toContain('bluebird');
  });

  it('STRUCTURAL — the dispatch route passes a caller (the behavioural leg cannot see a regression at the call site)', () => {
    // The leg above proves the MECHANISM honours a caller. It cannot notice if
    // `routes/agents.ts` stops passing one — which is exactly the defect D6 fixed. This
    // pins the call site, the way the repo pins other cross-file obligations.
    // ADR 0889 D3 — the call moved to the shared lane; pin both the lane's reader and
    // the route handing the lane its user.
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const lane = readFileSync(join(srcDir, 'host', 'liveDispatchLane.ts'), 'utf8');
    const call = /resolveAgentKnowledgeRetrieve\(([\s\S]*?)\);/.exec(lane);
    expect(call, 'the dispatch lane must still call resolveAgentKnowledgeRetrieve').toBeTruthy();
    expect(call![1], 'ADR 0664 D6 — the reader is re-resolved on this lane').toContain('input.userId');
    const route = readFileSync(join(srcDir, 'routes', 'agents.ts'), 'utf8');
    expect(route, 'the dispatch route hands the lane its user').toMatch(/buildLiveDispatchLane\(\{[\s\S]{0,400}userId: req\.userId/);
  });
});

// ── ADR 1285 (KNO-13) — restriction by role, and brand scope, at every exit ──
interface Doc { documentId: string }
async function restrictedFixture() {
  const owner = client();
  const tenantId = `org:kb-kno13-${Date.now()}-${n++}`;
  const login = await owner.post('/host/openwop-app/test/login', { email: `owner-${n++}@acme.test`, tenantId });
  expect(login.status).toBe(201);
  const ownerId = login.body?.user?.userId as string;
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  const orgId = org.body?.orgId as string;
  const finance = await createCustomRole({ tenantId, orgId, name: 'Finance', scopes: ['workspace:read'] });
  const join = async (roles: string[]) => {
    const c = client();
    const l = await c.post('/host/openwop-app/test/login', { email: `m-${n++}@acme.test`, tenantId });
    const id = l.body?.user?.userId as string;
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: id, roles });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    return { c, id };
  };
  const fin = await join(['viewer', finance.roleId]);
  const viewer = await join(['viewer']);
  const editor = await join(['editor']);
  const col = await createCollection(tenantId, orgId, ownerId, { name: 'Company facts' });
  const pub = await ingestDocument(tenantId, orgId, ownerId, col.collectionId, { title: 'Price list', text: 'Bluebird pricing: the starter plan costs 49 dollars a month.' }, {}, { subject: ownerId }) as unknown as Doc;
  const board = await ingestDocument(tenantId, orgId, ownerId, col.collectionId, { title: 'Board minutes', text: 'Bluebird revenue target is twelve million for the year.' }, {}, { subject: ownerId }) as unknown as Doc;
  const base = `/host/openwop-app/kb/orgs/${encodeURIComponent(orgId)}/collections/${encodeURIComponent(col.collectionId)}`;
  return { owner, ownerId, tenantId, orgId, finance, fin, viewer, editor, collectionId: col.collectionId, pub, board, base };
}
const titles = (rows: Array<{ title?: string }>) => rows.map((r) => r.title).sort();

describe('ADR 1285 (KNO-13) — a restricted document', () => {
  it('is in no read for a member without the role or a caller with no person; the role holder and the owner read it', async () => {
    const f = await restrictedFixture();
    // Only a holder of `host:members:manage` may restrict; the role must exist; owner/admin are implied.
    expect((await f.viewer.c.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: [f.finance.roleId] })).status).toBe(403);
    expect((await f.editor.c.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: [f.finance.roleId] })).status).toBe(403);
    const bad = await f.owner.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: ['role-nope'] });
    expect([bad.status, bad.body?.details?.field, (bad.body?.details as { reason?: string } | undefined)?.reason]).toEqual([400, 'restrictedTo', 'unknown']);
    expect(((await f.owner.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: ['admin'] })).body?.details as { reason?: string } | undefined)?.reason).toBe('implied');
    const ok = await f.owner.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: [f.finance.roleId] });
    expect([ok.status, (ok.body as { restrictedTo?: string[] } | undefined)?.restrictedTo]).toEqual([200, [f.finance.roleId]]);
    const audit = (await listChain(f.tenantId)).filter((e) => e.kind === 'kb.access.changed');
    expect(audit.map((e) => [e.payload.documentId, e.payload.actor, e.payload.before, e.payload.after])).toEqual([[f.board.documentId, f.ownerId, null, [f.finance.roleId]]]);

    const { tenantId, orgId, collectionId } = f;
    const as = (subject?: string) => (subject ? { subject } : {});
    for (const [who, caller, sees] of [
      ['viewer', as(f.viewer.id), false], ['editor', as(f.editor.id), false], ['no person', as(), false], ['pre-authorized', PREAUTHORIZED_CALLER, false],
      ['finance', as(f.fin.id), true], ['owner', as(f.ownerId), true],
    ] as const) {
      const expectTitles = sees ? ['Board minutes', 'Price list'] : ['Price list'];
      expect(titles(await listDocuments(tenantId, orgId, collectionId, caller)), who).toEqual(expectTitles);
      expect(Boolean(await getDocument(tenantId, orgId, collectionId, f.board.documentId, caller)), who).toBe(sees);
      const hits = await searchDetailed(tenantId, orgId, collectionId, 'bluebird revenue pricing', 8, 'hybrid', caller);
      expect([[...new Set(hits.hits.map((h) => h.title))].sort(), hits.skippedRestricted], who).toEqual([expectTitles, sees ? undefined : 1]);
      const rag = await ragQuery(tenantId, orgId, collectionId, 'bluebird revenue', 8, undefined, caller);
      expect([rag.citations.map((c) => c.title).sort(), rag.skippedRestricted], who).toEqual([expectTitles, sees ? undefined : 1]);
      // The tenant-wide lane (ctx.knowledge, agents, chat tools) searches as the
      // maintenance caller and must still apply THIS caller's gate.
      const tr = await tenantRetrieve(tenantId, { query: 'bluebird revenue pricing', collectionIds: [collectionId], resultLimit: 8 }, caller);
      expect([...new Set((tr?.chunks ?? []).map((c) => c.documentTitle))].sort(), who).toEqual(expectTitles);
    }
    // By-id writes give the same not-found to a member who may not read it.
    expect((await f.editor.c.patch(`${f.base}/documents/${f.board.documentId}`, { folder: 'x' })).status).toBe(404);
    expect((await f.editor.c.del(`${f.base}/documents/${f.board.documentId}`)).status).toBe(404);
    expect((await f.editor.c.put(`${f.base}/documents/${f.board.documentId}/brands`, { brands: null })).status).toBe(404);
    expect(Boolean(await getDocument(tenantId, orgId, collectionId, f.board.documentId, as(f.ownerId)))).toBe(true);
    // Clearing restores everyone.
    expect((await f.owner.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: null })).status).toBe(200);
    expect(titles(await listDocuments(tenantId, orgId, collectionId, as(f.viewer.id)))).toEqual(['Board minutes', 'Price list']);
  });

  it('an editor who may not read it cannot correct it; a correction by the owner keeps it restricted', async () => {
    const f = await restrictedFixture();
    const doc = `${f.base}/documents/${f.board.documentId}`;
    expect((await f.owner.put(`${doc}/access`, { restrictedTo: [f.finance.roleId] })).status).toBe(200);
    const fix = { edits: [{ find: 'twelve million', replace: 'thirteen million' }], expectedRevision: 1 };
    expect((await f.editor.c.post(`${doc}/corrections`, fix)).status).toBe(404);
    // Not even which revision it has, or whether it holds a phrase: a 409 would say.
    expect((await f.editor.c.post(`${doc}/corrections`, { ...fix, expectedRevision: 2 })).status).toBe(404);
    expect((await f.editor.c.post(`${doc}/corrections`, { ...fix, edits: [{ find: 'no such phrase', replace: 'x' }] })).status).toBe(404);
    expect((await f.editor.c.post(`${doc}/refresh`)).status).toBe(404);
    const read = async (subject: string) => getDocument(f.tenantId, f.orgId, f.collectionId, f.board.documentId, { subject });
    expect((await read(f.ownerId))?.text).toContain('twelve million');
    expect((await f.owner.post(`${doc}/corrections`, fix)).status).toBe(200);
    expect(await read(f.ownerId)).toMatchObject({ text: 'Bluebird revenue target is thirteen million for the year.', restrictedTo: [f.finance.roleId] });
    expect([Boolean(await read(f.fin.id)), await read(f.viewer.id), await read(f.editor.id)]).toEqual([true, null, null]);
  });

  it('a restricted collection is invisible (listings, by-id, search, tenant retrieve) to a member without the role', async () => {
    const f = await restrictedFixture();
    expect((await f.owner.put(`${f.base}/access`, { restrictedTo: [f.finance.roleId] })).status).toBe(200);
    const { tenantId, orgId, collectionId } = f;
    expect(await getCollection(tenantId, orgId, collectionId, { subject: f.viewer.id })).toBeNull();
    expect((await listCollections(tenantId, orgId, { subject: f.viewer.id })).map((c) => c.collectionId)).toEqual([]);
    expect((await listCollections(tenantId, orgId, PREAUTHORIZED_CALLER)).map((c) => c.collectionId)).toEqual([]);
    await expect(searchDetailed(tenantId, orgId, collectionId, 'bluebird', 8, 'hybrid', { subject: f.viewer.id })).rejects.toMatchObject({ httpStatus: 404 });
    expect((await tenantRetrieve(tenantId, { query: 'bluebird', resultLimit: 8 }, { subject: f.viewer.id }))?.chunks).toEqual([]);
    expect((await tenantRetrieve(tenantId, { query: 'bluebird', resultLimit: 8 }, {}))?.chunks).toEqual([]);
    expect((await f.viewer.c.post(`${f.base}/search`, { query: 'bluebird' })).status).toBe(404);
    expect((await getCollection(tenantId, orgId, collectionId, { subject: f.fin.id }))?.collectionId).toBe(collectionId);
    expect(((await tenantRetrieve(tenantId, { query: 'bluebird', resultLimit: 8 }, { subject: f.fin.id }))?.chunks ?? []).length).toBeGreaterThan(0);
  });
});

describe('ADR 1309 D2 — the whole-library search of one org', () => {
  interface OrgHit { collectionId: string; collectionName: string; documentId: string; title: string; chunkIndex: number | null; text: string }
  const hitsOf = (r: Res) => ((r.body as { results?: OrgHit[] } | undefined)?.results ?? []);
  it('ranks every collection the caller may read and nothing else: no restricted document, no private project corpus, no other org', async () => {
    const f = await restrictedFixture();
    const { tenantId, orgId, ownerId } = f;
    expect((await f.owner.put(`${f.base}/documents/${f.board.documentId}/access`, { restrictedTo: [f.finance.roleId] })).status).toBe(200);
    const second = await createCollection(tenantId, orgId, ownerId, { name: 'Case studies' });
    await ingestDocument(tenantId, orgId, ownerId, second.collectionId, { title: 'Bluebird case study', text: 'Bluebird cut onboarding time in half for a retail client.' }, {}, { subject: ownerId });
    // A private project the viewer is not in, holding the same word.
    const project = await createProject(tenantId, orgId, { name: 'Private project' });
    await addProjectMember(tenantId, project.id, `user:${f.fin.id}`, 'contributor');
    await setProjectVisibility(tenantId, project.id, 'private');
    const bound = await createCollection(tenantId, orgId, ownerId, { name: 'Project corpus' }, { boundSubject: projectSubject(project.id) });
    await ingestDocument(tenantId, orgId, ownerId, bound.collectionId, { title: 'Project bluebird plan', text: 'Bluebird project plan for the private launch.' }, {}, PREAUTHORIZED_CALLER);
    // Another org in the same tenant, holding the same word.
    const otherOrg = (await f.owner.post('/host/openwop-app/orgs', { name: 'Other' })).body?.orgId as string;
    const otherCol = await createCollection(tenantId, otherOrg, ownerId, { name: 'Other facts' });
    await ingestDocument(tenantId, otherOrg, ownerId, otherCol.collectionId, { title: 'Other org bluebird', text: 'Bluebird in the other org is a different product.' }, {}, { subject: ownerId });

    const url = `/host/openwop-app/kb/orgs/${encodeURIComponent(orgId)}/search`;
    const body = { query: 'bluebird revenue pricing onboarding plan', topK: 20 };
    const seen = async (c: Client) => { const r = await c.post(url, body); expect(r.status, JSON.stringify(r.body)).toBe(200); return [...new Set(hitsOf(r).map((h) => h.title))].sort(); };
    expect(await seen(f.viewer.c)).toEqual(['Bluebird case study', 'Price list']);
    expect(await seen(f.editor.c)).toEqual(['Bluebird case study', 'Price list']);
    expect(await seen(f.fin.c)).toEqual(['Bluebird case study', 'Board minutes', 'Price list', 'Project bluebird plan']);
    // Each hit names its collection and its passage, so the page can open it there.
    const one = hitsOf(await f.viewer.c.post(url, body)).find((h) => h.title === 'Bluebird case study');
    expect([one?.collectionId, one?.collectionName, one?.documentId.length ? 'id' : 'none', one?.chunkIndex]).toEqual([second.collectionId, 'Case studies', 'id', 0]);
    // A member of no org here, and a bad query.
    const stranger = client();
    await stranger.post('/host/openwop-app/test/login', { email: `s-${n++}@acme.test`, tenantId });
    expect((await stranger.post(url, body)).status).toBe(403);
    const empty = await f.viewer.c.post(url, { query: '  ' });
    expect([empty.status, empty.body?.details?.field]).toEqual([400, 'query']);
  });

  it('an org with no collection the caller may read answers an empty list, never the demo corpus', async () => {
    const f = await restrictedFixture();
    expect((await f.owner.put(`${f.base}/access`, { restrictedTo: [f.finance.roleId] })).status).toBe(200);
    const r = await f.viewer.c.post(`/host/openwop-app/kb/orgs/${encodeURIComponent(f.orgId)}/search`, { query: 'bluebird' });
    expect([r.status, hitsOf(r)]).toEqual([200, []]);
    const fresh = client();
    const tenantId = `org:kb-empty-${Date.now()}-${n++}`;
    const freshId = (await fresh.post('/host/openwop-app/test/login', { email: `e-${n++}@acme.test`, tenantId })).body?.user?.userId as string;
    const org = (await fresh.post('/host/openwop-app/orgs', { name: 'Empty' })).body?.orgId as string;
    const none = await fresh.post(`/host/openwop-app/kb/orgs/${encodeURIComponent(org)}/search`, { query: 'workflow' });
    expect([none.status, hitsOf(none)]).toEqual([200, []]);
    // The same person's OTHER org has knowledge they may read. An empty org must not answer
    // from it: an empty id list means "every collection" to the tenant-wide retrieval, so
    // the early answer and the org filter after it both stand between the two orgs.
    const full = (await fresh.post('/host/openwop-app/orgs', { name: 'Full' })).body?.orgId as string;
    const fullCol = await createCollection(tenantId, full, freshId, { name: 'Full facts' });
    await ingestDocument(tenantId, full, freshId, fullCol.collectionId, { title: 'Workflow guide', text: 'Workflow approvals need two reviewers.' }, {}, { subject: freshId });
    const fromFull = await fresh.post(`/host/openwop-app/kb/orgs/${encodeURIComponent(full)}/search`, { query: 'workflow approvals' });
    expect(hitsOf(fromFull).map((h) => h.title)).toContain('Workflow guide');
    const stillNone = await fresh.post(`/host/openwop-app/kb/orgs/${encodeURIComponent(org)}/search`, { query: 'workflow approvals' });
    expect([stillNone.status, hitsOf(stillNone)]).toEqual([200, []]);
  });
});

describe('ADR 1285 (KNO-13) — brands', () => {
  it("a brand's retrieval ranks its own and untagged documents, never another brand's; no brand changes nothing", async () => {
    const f = await restrictedFixture();
    const { tenantId, orgId, collectionId } = f;
    const a = await createBrand(tenantId, orgId, f.ownerId, { name: 'Alpha' });
    const b = await createBrand(tenantId, orgId, f.ownerId, { name: 'Beta' });
    const beta = await ingestDocument(tenantId, orgId, f.ownerId, collectionId, { title: 'Beta launch', text: 'Bluebird beta launch: the beta plan costs 59 dollars.' }, {}, { subject: f.ownerId }) as unknown as Doc;
    expect((await f.viewer.c.put(`${f.base}/documents/${beta.documentId}/brands`, { brands: [b.id] })).status).toBe(403);
    expect((await f.editor.c.put(`${f.base}/documents/${beta.documentId}/brands`, { brands: ['nope'] })).status).toBe(400);
    expect((await f.editor.c.put(`${f.base}/documents/${beta.documentId}/brands`, { brands: [b.id] })).status).toBe(200);
    expect((await f.editor.c.put(`${f.base}/documents/${f.pub.documentId}/brands`, { brands: [a.id] })).status).toBe(200);
    expect((await listChain(tenantId)).filter((e) => e.kind === 'kb.brands.changed').map((e) => e.payload.after)).toEqual([[b.id], [a.id]]);
    const owner = { subject: f.ownerId };
    const forBrand = async (brandId?: string) => {
      const r = await searchDetailed(tenantId, orgId, collectionId, 'bluebird plan costs revenue', 8, 'hybrid', owner, undefined, brandId ? { brandId } : undefined);
      return [[...new Set(r.hits.map((h) => h.title))].sort(), r.skippedOtherBrand];
    };
    expect(await forBrand(a.id)).toEqual([['Board minutes', 'Price list'], 1]); // Alpha + untagged
    expect(await forBrand(b.id)).toEqual([['Beta launch', 'Board minutes'], 1]); // Beta + untagged
    expect(await forBrand()).toEqual([['Beta launch', 'Board minutes', 'Price list'], undefined]);
    const rag = await ragQuery(tenantId, orgId, collectionId, 'bluebird plan', 8, { brandId: a.id }, owner);
    expect([rag.citations.map((c) => c.title).sort(), rag.skippedOtherBrand]).toEqual([['Board minutes', 'Price list'], 1]);
    // The collection's brand applies to its untagged documents.
    expect((await f.editor.c.put(`${f.base}/brands`, { brands: [b.id] })).status).toBe(200);
    expect(await forBrand(a.id)).toEqual([['Price list'], 2]);
    // Brand narrows grounding only: every document is still readable.
    expect(titles(await listDocuments(tenantId, orgId, collectionId, { subject: f.viewer.id }))).toEqual(['Beta launch', 'Board minutes', 'Price list']);
    const tr = await tenantRetrieve(tenantId, { query: 'bluebird plan costs', collectionIds: [collectionId], resultLimit: 8, brandId: a.id }, owner);
    expect([...new Set((tr?.chunks ?? []).map((c) => c.documentTitle))].sort()).toEqual(['Price list']);
  });

  it('the options read lists the roles a restriction may name and the org brands', async () => {
    const f = await restrictedFixture();
    const alpha = await createBrand(f.tenantId, f.orgId, f.ownerId, { name: 'Alpha' });
    const o = await f.viewer.c.get(`/host/openwop-app/kb/orgs/${encodeURIComponent(f.orgId)}/access-options`);
    expect(o.status).toBe(200);
    expect(o.body).toEqual({
      roles: [{ roleId: 'viewer', name: 'Viewer', builtIn: true }, { roleId: 'editor', name: 'Editor', builtIn: true }, { roleId: f.finance.roleId, name: 'Finance', builtIn: false }],
      brands: [{ brandId: alpha.id, name: 'Alpha', archived: false }],
    });
    // Another org's member reads none of it.
    const other = await restrictedFixture();
    expect((await other.owner.get(`/host/openwop-app/kb/orgs/${encodeURIComponent(f.orgId)}/access-options`)).status).toBe(404);
  });
});
