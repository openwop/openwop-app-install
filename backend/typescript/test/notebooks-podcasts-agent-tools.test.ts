/**
 * CFP-1 remediation — the notebooks Research Analyst + podcasts Producer real
 * chat tools (CHAT-FIRST-PORT-AUDIT #1 / blocker B1).
 *
 * The contract under test: each agent pack's `toolAllowlist` entries now RESOLVE
 * to registered conversational tools (not raw node typeIds silently dropped at
 * dispatch), gated exactly like the feature's HTTP routes — per-tenant toggle,
 * acting user, notebook/org access. Reads fail EMPTY; actions fail TYPED and
 * ignite the real workflow run through the owner. Boots the REAL app (the ADR
 * 0308 D2 registration seam is what's under test).
 *
 * Toggle state is GLOBAL and both features default OFF, so `beforeAll` turns both on
 * and every case that turns one off restores it in `finally` — each case passes alone
 * and in any order (wave 20 found five that passed only because an earlier case had
 * left a toggle on).
 *
 * What reds it (sabotage-witnessed, /grade-tests wave 20): each guard in both tools'
 * `run` (acting user, toggle, access/not-found, template, profile), the dispatch
 * workflow id, the ignition dedupe, the shared `surfaceOptCount` topK rule and its
 * control, the SSoT-generated topK prose, the agent pack allowlist, and the podcasts
 * tool registration.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider, builtinAgentToolIds, builtinAgentTool } from '../src/host/agentToolProvider.js';
import {
  NOTEBOOKS_SEARCH_TOOL_ID, NOTEBOOKS_ASK_TOOL_ID, NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID,
} from '../src/features/notebooks/agentTools.js';
import {
  PODCASTS_LIST_TOOL_ID, PODCASTS_PRODUCE_TOOL_ID, PODCASTS_INGEST_TOOL_ID,
} from '../src/features/podcasts/agentTools.js';
import { storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { getChainBackedWorkflow } from '../src/host/chainBackedWorkflows.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import { setProjectVisibility, createProject } from '../src/features/projects/projectsService.js';
import { createNotebook, addSource } from '../src/features/notebooks/notebooksService.js';
import { DEFAULT_TOP_K } from '../src/features/kb/kbService.js';
import { createSpeakerProfile, createEpisodeProfile, createEpisode, getEpisode } from '../src/features/podcasts/podcastsService.js';

const TENANT = 'default';
const ORG = 'default';
const USER = 'u-1';
const OTHER = 'u-other';
const OTHER_ORG = 'org-other';

let server: http.Server;
let storage: Storage;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { void (server.address() as AddressInfo); res(); }); });
  await createOrg({ tenantId: TENANT, createdBy: USER, name: 'Acme', ownerSubject: USER, orgId: ORG });
  // A SECOND org in the same tenant that USER is not a member of — the home of a
  // notebook that EXISTS but USER cannot read (the no-access leg below).
  await createOrg({ tenantId: TENANT, createdBy: OTHER, name: 'Other', ownerSubject: OTHER, orgId: OTHER_ORG });
  await setToggle('notebooks', 'on');
  await setToggle('podcasts', 'on');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const setToggle = async (id: string, status: 'on' | 'off'): Promise<void> => {
  const d = getToggleDefault(id);
  if (d) await saveConfig({ ...d, status }, 'test');
};

function provider(scope: { actingUserId?: string; conversationId?: string; runId?: string } = {}) {
  return createAgentToolProvider({ tenantId: TENANT, ...scope });
}
const parse = (s: string) => JSON.parse(s) as Record<string, unknown>;

describe('CFP-1 — pack allowlists are exactly the registered tool ids', () => {
  const readPack = (name: string) => JSON.parse(
    readFileSync(new URL(`../../../packs/${name}/pack.json`, import.meta.url), 'utf8'),
  ) as { agents: { toolAllowlist: string[] }[] };

  it('notebooks researcher allowlist = the three registered ids', () => {
    const allow = readPack('vendor.openwop-app.notebooks.agents').agents[0]!.toolAllowlist;
    expect([...allow].sort()).toEqual(
      [NOTEBOOKS_SEARCH_TOOL_ID, NOTEBOOKS_ASK_TOOL_ID, NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID].sort(),
    );
  });
  it('podcasts producer allowlist = the three registered ids', () => {
    const allow = readPack('vendor.openwop-app.podcasts.agents').agents[0]!.toolAllowlist;
    expect([...allow].sort()).toEqual([PODCASTS_LIST_TOOL_ID, PODCASTS_PRODUCE_TOOL_ID, PODCASTS_INGEST_TOOL_ID].sort());
  });
  /**
   * ADR 0602 — the `topK` DEFAULT a model is told must equal the one retrieval
   * actually applies. Both tools said "default 5" in prose while
   * `kbService.clampTopK` substituted 8: a number the model reasons about when it
   * decides whether to ask for more, hand-copied into a schema description and
   * wrong. CLAUDE.md § "AI↔app information exchange" makes this a non-negotiable —
   * schema text reaching a model is generated from its SSoT or test-pinned to it.
   * The description is now a template literal over `DEFAULT_TOP_K`, so this test
   * pins the JOIN (advertisement ≡ behaviour), not the number.
   */
  it('the advertised topK default equals the retrieval SSoT, and the bound equals the schema', () => {
    const tools = [NOTEBOOKS_SEARCH_TOOL_ID, NOTEBOOKS_ASK_TOOL_ID]
      .map((id) => builtinAgentTool(id))
      .filter((t): t is NonNullable<typeof t> => t !== undefined);
    // Non-vacuity floor: if the ids stop resolving, the loop below asserts nothing.
    expect(tools.length, 'neither read tool resolved — the assertions below are vacuous').toBe(2);
    for (const tool of tools) {
      const topK = (tool.def.inputSchema as { properties?: Record<string, { description?: string; maximum?: number }> })
        .properties?.topK;
      expect(topK, `${tool.def.name} declares no topK`).toBeDefined();
      expect(topK!.description, `${tool.def.name} advertises a default the retrieval does not use`)
        .toContain(`default ${DEFAULT_TOP_K}`);
      // The prose bound and the schema bound are the same number, from one constant.
      expect(topK!.description).toContain(`max ${topK!.maximum}`);
    }
  });

  it('all five ids register into the builtin surface', () => {
    const ids = builtinAgentToolIds();
    for (const id of [NOTEBOOKS_SEARCH_TOOL_ID, NOTEBOOKS_ASK_TOOL_ID, NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID, PODCASTS_LIST_TOOL_ID, PODCASTS_PRODUCE_TOOL_ID, PODCASTS_INGEST_TOOL_ID]) {
      expect(ids).toContain(id);
    }
  });
});

describe('notebooks read tools fail EMPTY (never success-with-empty as data)', () => {
  it('search: no acting user → empty hits/citations', async () => {
    await setToggle('notebooks', 'on');
    const out = await provider().executeTool({ name: NOTEBOOKS_SEARCH_TOOL_ID, input: { query: 'x', notebookId: 'nb-x' } });
    expect(out.isError).toBeFalsy();
    // NBK2-M1 — this used to pin the UNANNOTATED empty, the exact shape a
    // real no-match search returns. The describe block's own title says
    // "never success-with-empty as data"; without a note it WAS data.
    expect(parse(out.content)).toMatchObject({ hits: [], citations: [] });
    // The ACTING-USER note specifically: the looser /not a statement|no notebook was/
    // also matched the not-found note, so dropping this guard stayed green (wave 20).
    expect(parse(out.content).note, 'the model is told this is not an answer').toMatch(/human-initiated turn/i);
  });
  it('ask: toggle off → empty even with an acting user', async () => {
    await setToggle('notebooks', 'off');
    let out: { content: string };
    try {
      out = await provider({ actingUserId: USER }).executeTool({ name: NOTEBOOKS_ASK_TOOL_ID, input: { query: 'x', notebookId: 'nb-x' } });
    } finally {
      // Re-enable BEFORE asserting (and even if the call throws), so a failure here
      // can never leave the toggle off for the next case.
      await setToggle('notebooks', 'on');
    }
    const parsed = parse(out.content);
    expect(parsed).toMatchObject({ augmentedPrompt: '', citations: [], contexts: [] });
    expect(parsed.note, 'NBK2-M1 — an empty augmentedPrompt with no note reads as "the sources say nothing"').toMatch(/not enabled/i);
  });
  it('search: acting user but no access to the notebook → empty (no existence leak)', async () => {
    // A notebook that EXISTS, in an org USER is not a member of. (This case used to
    // search `nb-nonexistent`, which proves not-FOUND: the access check was then
    // double-guarded by `getNotebook` returning null, and dropping it stayed green.)
    const foreign = await createNotebook(TENANT, OTHER_ORG, OTHER, { name: 'Hidden' });
    await addSource(TENANT, foreign.id, OTHER, { title: 'Secret', text: 'Transformers secret findings.' });
    const p = provider({ actingUserId: USER });
    const denied = parse((await p.executeTool({ name: NOTEBOOKS_SEARCH_TOOL_ID, input: { query: 'transformers', notebookId: foreign.id } })).content);
    expect(denied).toMatchObject({ hits: [], citations: [] });
    expect(denied.note).toMatch(/not found or not accessible/i);
    // One note for denied AND missing — the existence non-leak: a model cannot tell
    // "exists but hidden" from "does not exist".
    const missing = parse((await p.executeTool({ name: NOTEBOOKS_SEARCH_TOOL_ID, input: { query: 'transformers', notebookId: 'nb-nonexistent' } })).content);
    expect(missing.note).toBe(denied.note);
  });
});

describe('notebooks write-transformation gates + ignites the real run', () => {
  it('requires a human-initiated turn', async () => {
    const out = await provider().executeTool({ name: NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID, input: { templateId: 'summary', sourceId: 's', notebookId: 'nb' } });
    expect(out.isError).toBe(true);
    expect(parse(out.content)).toMatchObject({ error: 'acting_user_required' });
  });
  it('fails closed when the toggle is off', async () => {
    await setToggle('notebooks', 'off');
    try {
      const out = await provider({ actingUserId: USER }).executeTool({ name: NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID, input: { templateId: 'summary', sourceId: 's', notebookId: 'nb' } });
      expect(out.isError).toBe(true);
      expect(parse(out.content)).toMatchObject({ error: 'feature_disabled' });
    } finally {
      await setToggle('notebooks', 'on');
    }
  });
  it('unknown notebook → not_found (shares the route access predicate)', async () => {
    const out = await provider({ actingUserId: USER }).executeTool({ name: NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID, input: { templateId: 'summary', sourceId: 's', notebookId: 'nb-nope' } });
    expect(out.isError).toBe(true);
    expect(parse(out.content)).toMatchObject({ error: 'not_found' });
  });
  it('grounds (search returns the source), then authors: starts the transform run', async () => {
    await setToggle('notebooks', 'on');
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'Repair NB' });
    const source = await addSource(TENANT, nb.id, USER, { title: 'Paper', text: 'Transformers scale with data and compute across many tasks.' });
    const p = provider({ actingUserId: USER });

    const search = parse((await p.executeTool({ name: NOTEBOOKS_SEARCH_TOOL_ID, input: { query: 'transformers', notebookId: nb.id } })).content);
    // Grounded: the source IS among the citations (any array used to pass).
    expect((search.citations as Array<{ documentId: string }>).map((c) => c.documentId)).toContain(source.documentId);

    const out = await p.executeTool({ name: NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID, input: { templateId: 'summary', sourceId: source.documentId, notebookId: nb.id } });
    expect(out.isError).toBeFalsy();
    const res = parse(out.content);
    expect(typeof res.runId).toBe('string');
    expect(res).toMatchObject({ templateId: 'summary', sourceId: source.documentId });

    const bad = await p.executeTool({ name: NOTEBOOKS_WRITE_TRANSFORMATION_TOOL_ID, input: { templateId: 'not-a-template', sourceId: source.documentId, notebookId: nb.id } });
    expect(bad.isError).toBe(true);
    expect(parse(bad.content)).toMatchObject({ error: 'validation_error' });
  });

  /**
   * ADR 0602 § Correction log, item D (`M5`). These two tools kept hand-written
   * copies of the count rule that had already diverged from the shared helper
   * (no `Number.isFinite`), in the MODEL-FACING lane. Both now go through
   * `surfaceOptCount`, and a present-but-unusable `topK` is REPORTED to the
   * model as a typed tool error rather than silently becoming the host default —
   * a wrong-sized grounded context is exactly the success-with-wrong this ADR
   * is about, and the model can repair from an error it can read.
   */
  it('an unusable topK is a typed tool error on BOTH read tools, and an absent one is not (M5)', async () => {
    await setToggle('notebooks', 'on');
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'TopK NB' });
    await addSource(TENANT, nb.id, USER, { title: 'Paper', text: 'Transformers scale with data and compute.' });
    const p = provider({ actingUserId: USER });

    for (const name of [NOTEBOOKS_SEARCH_TOOL_ID, NOTEBOOKS_ASK_TOOL_ID]) {
      for (const topK of ['5', 0.5, Number.POSITIVE_INFINITY]) {
        const out = await p.executeTool({ name, input: { query: 'transformers', notebookId: nb.id, topK } });
        expect(out.isError, `${name} accepted topK=${String(topK)}`).toBe(true);
        expect(parse(out.content)).toMatchObject({ error: 'validation_error' });
      }
      // The control: without this, a tool that errored on EVERYTHING would pass
      // the three assertions above. Absent still means "the callee's default".
      const ok = await p.executeTool({ name, input: { query: 'transformers', notebookId: nb.id } });
      expect(ok.isError, `${name} rejected an absent topK`).toBeFalsy();
      // And a legal count is still a success, so the guard is not simply "reject
      // anything present".
      const bounded = await p.executeTool({ name, input: { query: 'transformers', notebookId: nb.id, topK: 1 } });
      expect(bounded.isError, `${name} rejected topK=1`).toBeFalsy();
    }
  });
});

describe('podcasts.list read tool', () => {
  it('no acting user → empty collections', async () => {
    // TRIPLE GUARD — CONFIRMED CEILING (wave 20 reprobe `pa-pod-list-noactor-combo`):
    // (1) the tool's own `!scope.actingUserId`, (2) `resolveOrgScope`'s
    // `acting_user_required`, (3) `resolveEffectiveAccess(subject: undefined)` → no
    // scope → `forbidden_scope`; (2) and (3) are mapped to this same empty result.
    // Removing (1)+(2) TOGETHER stayed green here (guard 3 holds) and redded only the
    // produce tool's `requires a human-initiated turn` case, which witnesses (2).
    const out = await provider().executeTool({ name: PODCASTS_LIST_TOOL_ID, input: {} });
    expect(out.isError).toBeFalsy();
    expect(parse(out.content)).toEqual({ episodeProfiles: [], speakerProfiles: [], shows: [], episodes: [] });
  });
  it('acting user + access → the org building blocks', async () => {
    const created = await createSpeakerProfile(TENANT, ORG, { name: 'Duo', speakers: [{ name: 'A', voiceId: 'v1' }, { name: 'B', voiceId: 'v2' }] });
    const out = await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_LIST_TOOL_ID, input: { orgId: ORG } });
    const res = parse(out.content) as { speakerProfiles: Array<{ id: string }> };
    // THIS case's profile (other cases create profiles in the same shared org).
    expect(res.speakerProfiles.map((p) => p.id)).toContain(created.id);
  });
  it('ADR 1115 D1 (`PODC93-3`) — a private notebook\'s episode is hidden from an org reader who is not a notebook member, as on GET /episodes', async () => {
    // An org reader who is not a notebook member (since ADR 1118 a non-member editor is
    // hidden too; projects-route.test.ts witnesses that).
    const MEMBER = 'u-pod-member';
    await createMember({ tenantId: TENANT, orgId: ORG, subject: MEMBER, displayName: 'Member', roles: ['viewer'] });
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'Private pod NB' });
    const cast = await createSpeakerProfile(TENANT, ORG, { name: 'Solo', speakers: [{ name: 'Host', voiceId: 'v1' }] });
    const fmt = await createEpisodeProfile(TENANT, ORG, { name: 'Fmt', speakerProfileId: cast.id });
    const episode = await createEpisode(TENANT, ORG, { notebookId: nb.id, episodeProfileId: fmt.id, title: 'Secret episode' });
    const ids = async (who: string): Promise<string[]> =>
      (parse((await provider({ actingUserId: who }).executeTool({ name: PODCASTS_LIST_TOOL_ID, input: { orgId: ORG } })).content) as { episodes: Array<{ id: string }> }).episodes.map((e) => e.id);
    // CONTROL — org-visible: the member sees it.
    expect(await ids(MEMBER)).toContain(episode.id);
    await setProjectVisibility(TENANT, nb.id, 'private');
    expect(await ids(MEMBER), 'the tool used to list it, handing out the id the publish door accepted').not.toContain(episode.id);
    expect(await ids(USER), 'the notebook\'s owner still sees it').toContain(episode.id);
  });
});

describe('podcasts.produce gates + ignites the real generation run', () => {
  it('fails closed when the toggle is off', async () => {
    await setToggle('podcasts', 'off');
    try {
      const out = await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input: { notebookId: 'nb', episodeProfileId: 'ep' } });
      expect(out.isError).toBe(true);
      expect(parse(out.content)).toMatchObject({ error: 'feature_disabled' });
    } finally {
      await setToggle('podcasts', 'on');
    }
  });
  it('requires a human-initiated turn', async () => {
    const out = await provider().executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input: { notebookId: 'nb', episodeProfileId: 'ep' } });
    expect(out.isError).toBe(true);
    expect(parse(out.content)).toMatchObject({ error: 'acting_user_required' });
  });
  it('unknown episode profile → validation_error', async () => {
    const out = await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input: { notebookId: 'nb', episodeProfileId: 'ep-nope', orgId: ORG } });
    expect(out.isError).toBe(true);
    expect(parse(out.content)).toMatchObject({ error: 'validation_error' });
  });
  it('produces from a real notebook + episode profile: starts podcasts.generate', async () => {
    await setToggle('notebooks', 'on');
    await setToggle('podcasts', 'on');
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'Pod NB' });
    const cast = await createSpeakerProfile(TENANT, ORG, { name: 'Solo', speakers: [{ name: 'Host', voiceId: 'v1' }] });
    const ep = await createEpisodeProfile(TENANT, ORG, { name: 'Weekly', speakerProfileId: cast.id, segmentCount: 3 });
    const out = await provider({ actingUserId: USER }).executeTool({
      name: PODCASTS_PRODUCE_TOOL_ID,
      input: { notebookId: nb.id, episodeProfileId: ep.id, title: 'Ep 1', orgId: ORG },
    });
    expect(out.isError).toBeFalsy();
    const res = parse(out.content);
    expect(typeof res.episodeId).toBe('string');
    expect(typeof res.runId).toBe('string');
    expect(res.status).toBe('queued');
    // The episode row the run generates INTO exists, bound to this notebook + profile.
    const listed = parse((await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_LIST_TOOL_ID, input: { orgId: ORG } })).content) as { episodes: Array<{ id: string; notebookId: string; episodeProfileId: string }> };
    expect(listed.episodes.find((e) => e.id === res.episodeId)).toMatchObject({ notebookId: nb.id, episodeProfileId: ep.id });
  });
  it('ADR 1115 D1/D4 — produce refuses a project with no sources, and notebooks turned off, typed', async () => {
    const plain = await createProject(TENANT, ORG, { name: 'Plain project' }, USER);
    const cast = await createSpeakerProfile(TENANT, ORG, { name: 'Solo', speakers: [{ name: 'Host', voiceId: 'v1' }] });
    const fmt = await createEpisodeProfile(TENANT, ORG, { name: 'Fmt', speakerProfileId: cast.id });
    const none = await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input: { notebookId: plain.id, episodeProfileId: fmt.id, orgId: ORG } });
    expect(parse(none.content)).toMatchObject({ error: 'notebook_has_no_sources' });
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'Off NB' });
    await setToggle('notebooks', 'off');
    try {
      const off = await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input: { notebookId: nb.id, episodeProfileId: fmt.id, orgId: ORG } });
      expect(parse(off.content)).toMatchObject({ error: 'notebooks_disabled' });
    } finally {
      await setToggle('notebooks', 'on');
    }
  });
  it('ADR 1115 D5 — produce claims the episode for its run before it starts', async () => {
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'Claim NB' });
    const cast = await createSpeakerProfile(TENANT, ORG, { name: 'Solo', speakers: [{ name: 'Host', voiceId: 'v1' }] });
    const fmt = await createEpisodeProfile(TENANT, ORG, { name: 'Fmt', speakerProfileId: cast.id });
    const res = parse((await provider({ actingUserId: USER }).executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input: { notebookId: nb.id, episodeProfileId: fmt.id, title: 'Claimed', orgId: ORG } })).content);
    expect((await getEpisode(TENANT, res.episodeId as string))?.runId).toBe(res.runId);
  });
  it('a duplicate produce inside the window reuses the run — no second run, no orphan episode (HIGH-1)', async () => {
    await setToggle('notebooks', 'on');
    await setToggle('podcasts', 'on');
    const nb = await createNotebook(TENANT, ORG, USER, { name: 'Pod NB dup' });
    const cast = await createSpeakerProfile(TENANT, ORG, { name: 'Solo', speakers: [{ name: 'Host', voiceId: 'v1' }] });
    const ep = await createEpisodeProfile(TENANT, ORG, { name: 'Weekly', speakerProfileId: cast.id, segmentCount: 3 });
    const p = provider({ actingUserId: USER });
    const input = { notebookId: nb.id, episodeProfileId: ep.id, orgId: ORG };
    const first = parse((await p.executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input })).content);
    expect(typeof first.runId).toBe('string');
    const before = parse((await p.executeTool({ name: PODCASTS_LIST_TOOL_ID, input: { orgId: ORG } })).content);
    // an identical call moments later → REUSE, not a second ignition.
    const dup = parse((await p.executeTool({ name: PODCASTS_PRODUCE_TOOL_ID, input })).content);
    expect(dup.ignited).toBe(false);
    expect(dup.runId).toBe(first.runId);
    // and no orphan episode row was minted (createEpisode is behind the claim).
    const after = parse((await p.executeTool({ name: PODCASTS_LIST_TOOL_ID, input: { orgId: ORG } })).content);
    expect((after.episodes as unknown[]).length).toBe((before.episodes as unknown[]).length);
  });
});

// ADR 0562 P3b — bring a recorded episode in from UPLOADED audio. Uploads only: the
// tool takes a host asset of this tenant, never an outside link, and starts the
// `podcasts.ingest` chain, whose approval gate stands between the draft and the episode.
describe('podcasts.ingest gates + starts the ingest chain on the user\'s own upload', () => {
  const INGEST = 'podcasts-ai-ingest';
  const audio = (tenantId = TENANT, contentType = 'audio/mpeg', orgId = ORG) => storeMediaAsset(tenantId, { owner: { orgId }, contentBase64: Buffer.from('ID3 fake mp3').toString('base64'), contentType });
  const ingest = (input: Record<string, unknown>, actingUserId: string | null = USER) =>
    provider(actingUserId ? { actingUserId } : {}).executeTool({ name: PODCASTS_INGEST_TOOL_ID, input });

  it('is OFF by default: the tool refuses and creates nothing', async () => {
    const project = await createProject(TENANT, ORG, { name: 'Ingest off' }, USER);
    const a = await audio();
    const out = await ingest({ audioUrl: a.url, notebookId: project.id, orgId: ORG });
    expect(parse(out.content)).toMatchObject({ error: 'feature_disabled' });
  });

  it('refuses an outside link, another tenant\'s or another org\'s upload, a non-audio file, and another org\'s project', async () => {
    await setToggle(INGEST, 'on');
    try {
      const project = await createProject(TENANT, ORG, { name: 'Ingest refusals' }, USER);
      const theirs = await createProject(TENANT, OTHER_ORG, { name: 'Not yours' }, OTHER);
      const mine = await audio();
      for (const audioUrl of [
        'https://example.com/episode.mp3',
        (await audio('org:someone-else')).url,
        (await audio(TENANT, 'audio/mpeg', OTHER_ORG)).url,
        (await audio(TENANT, 'image/png')).url,
        '/host/openwop-app/assets/no-such-token',
        // A foreign host whose tail names a REAL token of this tenant (model-controlled input).
        `https://attacker.example${mine.url}`,
      ]) {
        expect(parse((await ingest({ audioUrl, notebookId: project.id, orgId: ORG })).content), audioUrl).toMatchObject({ error: 'audio_not_found' });
      }
      expect(parse((await ingest({ audioUrl: mine.url, notebookId: theirs.id, orgId: ORG })).content)).toMatchObject({ error: 'not_found' });
      expect(parse((await ingest({ audioUrl: mine.url, notebookId: project.id, orgId: ORG }, null)).content)).toMatchObject({ error: 'acting_user_required' });
    } finally { await setToggle(INGEST, 'off'); }
  });

  it('starts podcasts.ingest for the caller, with the upload as the episode\'s audio, claimed before the start', async () => {
    await setToggle(INGEST, 'on');
    try {
      const project = await createProject(TENANT, ORG, { name: 'Ingest ok' }, USER);
      const a = await audio();
      // The model's string is never what is stored: a versioned spelling of the same
      // asset is stored as the canonical serve path rebuilt from the token.
      const res = parse((await ingest({ audioUrl: a.url.replace('/host/', '/v2/host/'), notebookId: project.id, title: 'Field recording', orgId: ORG })).content);
      expect(res.status).toBe('queued');
      const row = await getEpisode(TENANT, res.episodeId as string);
      expect(a.url).toMatch(/^\/host\/openwop-app\/assets\/[A-Za-z0-9_-]+$/); // floor: the canonical serve path
      expect(row).toMatchObject({ source: 'ingest', notebookId: project.id, episodeProfileId: '', title: 'Field recording', audioMediaRef: a.url, runId: res.runId });
      expect(row?.clips.map((c) => c.url)).toEqual([a.url]);
      const run = await storage.getRun(res.runId as string);
      expect(run?.workflowId).toBe('podcasts.ingest');
      expect((run?.metadata as { actingUserId?: string } | undefined)?.actingUserId).toBe(USER);
      // A duplicate inside the window reuses the run and mints no second episode.
      const dup = parse((await ingest({ audioUrl: a.url.replace('/host/', '/v2/host/'), notebookId: project.id, title: 'Field recording', orgId: ORG })).content);
      expect([dup.ignited, dup.runId]).toEqual([false, res.runId]);
    } finally { await setToggle(INGEST, 'off'); }
  });

  it('the chain is transcribe → draft → apply, and nothing but apply (whose own review gates the write) touches the episode', () => {
    const def = getChainBackedWorkflow('podcasts.ingest');
    expect(def?.workflowId, 'podcasts.ingest resolves by id from the chain pack').toBe('podcasts.ingest');
    const types = def!.nodes.map((n) => n.typeId).sort();
    expect(types).toEqual(['feature.podcasts.nodes.ingest-apply', 'feature.podcasts.nodes.ingest-draft', 'feature.podcasts.nodes.ingest-transcribe']);
    const byType = (t: string) => def!.nodes.find((n) => n.typeId === t)!;
    const apply = byType('feature.podcasts.nodes.ingest-apply');
    const into = (n: { nodeId: string }) => (def!.edges ?? []).filter((e) => e.targetNodeId === n.nodeId).map((e) => `${def!.nodes.find((x) => x.nodeId === e.sourceNodeId)!.typeId}>${e.targetInput ?? ''}`).sort();
    expect(into(apply)).toEqual([
      'feature.podcasts.nodes.ingest-draft>draft',
      'feature.podcasts.nodes.ingest-transcribe>transcript',
    ]);
    expect(apply.outputRole).toBe('primary');
  });
});
