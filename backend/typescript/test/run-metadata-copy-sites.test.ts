/**
 * ADR 0604 review H1 — the ratchet over RUN-CREATION SITES THAT COPY ANOTHER
 * RUN'S METADATA.
 *
 * WHY THIS POPULATION, AND NOT THE ONE THE ADR ORIGINALLY WALKED. ADR 0604 §D1
 * closed "a born-OFF run acquires compaction on `:fork`" and said the
 * enumeration was done "by call graph". It was — over the READERS of
 * `run.metadata.compaction`. The property that actually needed enumerating is
 * the WRITE side: which run creators hand `insertRunWithStartContext` a
 * metadata blob COPIED from an existing run, rather than a fresh one. Every
 * such site must pass `derivedFromRun: true`, because the no-overwrite merge in
 * `stampRunStartContext` only protects a key that EXISTS — on a copied blob an
 * ABSENT key is inherited state, not a hole to fill.
 *
 * `derivedFromRun` had exactly ONE call site repo-wide when §D1 shipped
 * (`routes/runs.ts` `:fork`). The redrive route
 * (`POST /host/openwop-app/runs/redrive`) was the second copier and had
 * none, so it HALF-inherited: a present decision survived, an absent one was
 * re-resolved against the live toggle. Proved by execution, not by reading.
 *
 * ── THE INSTRUMENT, AND WHAT EACH LEG CAN AND CANNOT SEE ──
 *
 *  1. EXHAUSTIVE CLASSIFICATION (primary). The population is every non-test
 *     `src/**` file that inserts a run — `insertRunWithStartContext(` (the
 *     ADR 0099 seam) OR a bare `.insertRun(` (the two lanes that deliberately
 *     bypass it). A new run creator fails this file until somebody answers
 *     "where does this run's metadata come from?".
 *  2. `loadsExistingRun` is DERIVED FROM THE SOURCE, never declared. A file
 *     that both loads a run and creates one is where this defect can live, so a
 *     `FRESH` row in such a file must carry a real explanation of why the
 *     loaded run's metadata does not flow into the new one. That is the leg
 *     aimed at the judgment, not at the paperwork: the redrive route would have
 *     been forced to write that sentence and could not have.
 *  3. A COPY FINGERPRINT (secondary, and honestly a heuristic). It matches a
 *     spread of `source*`/`parent*`/`prev*`/`orig*` `.metadata`. It CANNOT see
 *     a copy laundered through a local with none of those names, and it is a
 *     spelling, so it is the third leg and never the only one. Its job is to
 *     catch a row that says FRESH while the file plainly copies — i.e. to make
 *     leg 1 harder to get wrong, not to replace it.
 *
 * The BEHAVIOURAL witness for both live copiers is
 * `test/tool-output-compaction-fork-real-path.test.ts` (real routes, real rows).
 * This file is the population; that file is the proof.
 *
 * Tracker TST-8W2-47. Red when a new creator is unclassified, a classified file
 * stops creating a run, a copier drops (or only comments) `derivedFromRun: true`,
 * a FRESH site passes it or spreads a source run's `.metadata`, or a known copier
 * loses the fingerprint (grade-tests w115 probes `w115g2-rm-*`).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from './helpers/stripComments.js';

const SRC = join(process.cwd(), 'src');

type MetadataSource =
  /** The new run's metadata is composed here (literal / client-supplied / host stamps). */
  | 'FRESH'
  /** The new run's metadata is a copy of an EXISTING run's ⇒ MUST pass `derivedFromRun: true`. */
  | 'COPIED_FROM_RUN'
  /** The seam itself — it receives a blob, it does not decide where one came from. */
  | 'SEAM';

/** file → where the inserted run's metadata comes from. A row is REQUIRED. */
const CLASSIFIED: Record<string, { source: MetadataSource; why: string }> = {
  'host/runInsert.ts': {
    source: 'SEAM',
    why: 'Defines insertRunWithStartContext and forwards `derivedFromRun` to stampRunStartContext. It is the consumer of this decision, never the maker.',
  },

  'routes/negotiationAuditRun.ts': {
    source: 'FRESH',
    why:
      'ADR 0858 P4: the §22/§23 invoke seams plant the run whose log records ' +
      '`negotiation.decided`. It composes the whole record itself (metadata is the literal ' +
      '`{ seededBy, purpose }`, status `completed`, it never executes). There is no source run.',
  },
  'routes/effectTransportRetrySeam.ts': {
    source: 'FRESH',
    why:
      'The RFC 0173 §D.2 G4 transport-retry seam composes the whole record itself — ' +
      'metadata is the literal `{ seededBy, seam }`. There is no source run: the seam ' +
      'mints a run so the effect it drives has somewhere to be recorded, and nothing ' +
      'is inherited, so there is no provenance to carry.',
  },
  'routes/effectSeamFireSeam.ts': {
    source: 'FRESH',
    why:
      'The RFC 0173 §C.2 fire seam composes the whole record itself — metadata is ' +
      'the literal `{ seededBy, seam }`. There is no source run: the point of the ' +
      'seam is to create a run that drives ONE declared manifest row into the ' +
      'Layer-2 ledger, so a scenario can fork it and read the projection. Its only ' +
      'run read, `storage.getRun(runId)`, is a status poll of the run it just inserted (so the 201 ' +
      'lands after the node ran); it reads `.status` only, AFTER the insert, so no metadata can flow ' +
      'into the new run from it. The run IS created in the ' +
      'CALLER\'s tenant rather than a fixture tenant — the scenario reads ' +
      '`GET /runs/{runId}/effects` back as the same caller, and a foreign-tenant ' +
      'run answers 403 id_tenant_mismatch.',
  },

  'routes/durabilitySeam.ts': {
    source: 'FRESH',
    why:
      'The RFC 0158 durability seam (ADR 0739) accepts a BRAND-NEW run through ' +
      '`buildRunRecord` — the same constructor `POST /runs` uses — with the literal ' +
      'metadata `{ seededBy, durabilityExercise }` plus the host-authoritative ' +
      'actingUserId/owner stamps taken from the caller. It loads no source run: ' +
      'the exercise is what happens to newly ACCEPTED work across a process death ' +
      '(or a double delivery), so there is no frozen decision to inherit and the ' +
      'derived leg below does not apply. Created in the CALLER\'s tenant so the ' +
      'suite can follow the run id it was handed across the restart.',
  },

  'routes/eventLogSeedSeam.ts': {
    source: 'FRESH',
    why:
      'The RFC 0176 era-2 seed seam composes the whole record itself — metadata is the literal ' +
      '`{ seededBy, era }` and there is no source run to copy from, because the point of the seam ' +
      'is to plant a fixture no existing run could produce. Its append route calls `storage.getRun` ' +
      'only to check the target is a seam-seeded (`metadata.seededBy`), non-terminal run of the ' +
      'caller\'s tenant before appending events to it; that route creates no run, and the seed route ' +
      'that does reads no run, so the loaded metadata never reaches an inserted one. ' +
      'It DOES set `eventLogSchemaVersion: 2` explicitly, which is the one ' +
      'field it must not leave to the adapter default (that default is era 3).',
  },

  // ── The two real copiers ──────────────────────────────────────────────
  'routes/runs.ts': {
    source: 'COPIED_FROM_RUN',
    why:
      '`POST /v1/runs/{id}:fork` spreads `sourceRun` and rebuilds metadata from `sourceRun.metadata` ' +
      '(re-deriving only actingUserId + the recorded authority block). ADR 0604 §D1. The source is ' +
      'loaded by `loadOwnedRun(req, storage, runId, \'runs:create\')`, the tenant-ownership gate, and its ' +
      'metadata IS copied (hence `derivedFromRun: true`). NOTE: the plain `POST /v1/runs` creator in the ' +
      'same file is FRESH — client metadata through buildRunRecord; its one run read, `storage.getRun` in ' +
      '`admittedLinkage`, loads the wildcard-credential parent only to verify tenant and copy its frozen ' +
      'compaction decision (ADR 0999 D1.3), never the blob. The file\'s other `storage.getRun` / ' +
      '`loadOwnedRun` calls serve reads, diff, cancel/pause/resume and status polls and create no run.',
  },
  'routes/workflowDebug.ts': {
    source: 'COPIED_FROM_RUN',
    why:
      'The bulk redrive loads each source with `loadOwnedRun(req, deps.storage, sourceRunId, ' +
      '\'runs:create\')` and copies `source.metadata`, deleting caller provenance and keeping execution ' +
      'parameters. ADR 0604 review H1 — this is the site the §D1 enumeration missed. Reserved keys are ' +
      'stripped by `buildRunRecord`; the registered inherited stamps (`host/inheritedRunMetadata.ts`: the ' +
      'ADR 0941 goal, the ADR 0942 autonomy stamp and fork posture) are then re-taken from the STORED SOURCE ' +
      'ROW, never the request, and inserted with `derivedFromRun` (ADR 0942 P1). (The debug-run ' +
      'creator in the same file is FRESH: `metadata: { launch: "draft" }` plus host stamps. Its other ' +
      '`loadOwnedRun(req, deps.storage, runId, \'runs:read\')` is the pin-prefill route, which reads a ' +
      'run\'s node outputs into pins and creates no run.)',
  },

  // ── Fresh creators that ALSO load a run (leg 2: each must say why) ─────
  'executor/subWorkflowDispatcher.ts': {
    source: 'FRESH',
    why:
      'Its `storage.getRun(cursorRunId)` walk loads the ancestor chain for the tenant, depth and cycle ' +
      'guards and keeps the direct parent\'s metadata; a second `storage.getRun(childRunId)` reads the ' +
      'child\'s final status after it ran. The child run is built from the reserved-stripped handoff plus ' +
      'narrow parent reads, never the parent metadata blob: the ADR 1108 operator plan-exemption stamp ' +
      '(`childPlanExemptionStamp`), the parent person as `orgScopeSubject` (ADR 0832 D3; `orgScopeSubjectStartedRun` beside it, ADR 1211 D5.1) and the keys features ' +
      'register in `host/inheritedRunMetadata.ts` (ADR 0941 D2b: the campaign run tag + frozen goal), ' +
      'copied through feature-owned projectors (campaign-ops projects orgId without approval authority). ' +
      'An inherited key that is ABSENT on the parent stays absent only if its contributor ' +
      'keys on another inherited value: the campaign goal contributor stamps only when the goal version ' +
      'equals the inherited tag\'s `goalVersion`, so a child never acquires a goal its parent lacked. ' +
      'A child is a new unit of work, not a copy.',
  },
  'host/canvasSurface.ts': {
    source: 'FRESH',
    why:
      'The canvas child is a fresh unit of work: causationCanvasId, the causing member as orgScopeSubject, ' +
      'and registered feature-owned projections from the tenant-checked parent row. Campaign-ops inherits ' +
      'only orgId, never approval execution authority or parent node-keyed agentBindings; child contributors ' +
      'freeze their own workflow bindings. Three `storage.getRun` calls: the ancestor walk ' +
      '(`storage.getRun(cursor)`) enforces depth/cycle/tenant guards and reads no metadata; ' +
      '`storage.getRun(scope.runId)` loads the parent row only to pass its metadata through ' +
      '`inheritedRunMetadata` (registered keys, never the blob); `storage.getRun(childRunId)` reads the ' +
      'child\'s terminal status after it ran. ' +
      '(The c.metadata spreads describe CANVAS records, not runs.)',
  },
  'host/mcpSemantics.ts': {
    source: 'FRESH',
    why:
      'Every MCP-originated run composes its own metadata literal (launchResolved / source / ' +
      'trustBoundary: "untrusted", RFC 0020 §D). Its one run read, `deps.storage.getRun(runId)` in ' +
      '`outcomeForRun`, reads the status of a run this file already created or resumed, AFTER the ' +
      'insert, to report the tool outcome; it never feeds run creation — an inbound MCP call is a new ' +
      'untrusted origin, so inheriting anything ' +
      'from an existing run would launder that trust boundary.',
  },
  'host/workflowEvalRunner.ts': {
    source: 'FRESH',
    why:
      'Each eval case builds `metadata: { launch: "draft" }` plus the host-side `launchResolved` / ' +
      '`eval` stamps. Its one run read, `deps.storage.getRun(run.runId)`, loads the case\'s OWN run in ' +
      'the `onRunTerminal` callback to collect assertion evidence and settle the verdict — after the ' +
      'insert, so nothing it reads can reach the new run\'s metadata.',
  },
  'routes/artifactTypeSeam.ts': {
    source: 'FRESH',
    why:
      'The RFC 0142 leg-B witness calls `buildRunRecord` with no metadata at all, then polls ' +
      '`getRun` for terminality. The poll is strictly AFTER the insert.',
  },
  'routes/compensationSeam.ts': {
    source: 'FRESH',
    why:
      'Both creators (the seam workflow and its §21 replay) use `metadata: {}`. The replay links to its ' +
      'source through `parentRunId` + `forkMode: "replay"` and `replayInvocationsFromRunId` — the ' +
      'EVENT stream, not the metadata blob. Nothing is copied. Its one `deps.storage.getRun(runId)` is ' +
      'in the §21 operator route, which loads a held plan\'s run to hand to ' +
      '`decideCompensationOperatorAction`; that route creates no run.',
  },
  'routes/triggerBridge.ts': {
    source: 'FRESH',
    why:
      'The trigger-delivered run composes launchResolved + triggerData + `trustBoundary: "untrusted"` ' +
      'from the DELIVERY, not from a run. Its one `deps.storage.getRun(result.runId)` is in the ingest ' +
      'driver route: it reads `metadata.triggerData` off the run `ingestExternalEvent` already created, ' +
      'to build the driver response. That route inserts no run itself, so the read feeds no creation.',
  },

  'features/channel-ingress/ingress.ts': {
    source: 'FRESH',
    why:
      'ADR 1042 D7 — the channel conversation run composes chatSessionId + channelIngress {lane, scope} + ' +
      '`trustBoundary: "untrusted"` from the THREAD, plus the host launchResolved stamp. ' +
      '`deps.storage.getRun(thread.runId)` loads the thread\'s previous conversation run, read only for its ' +
      'status (plus its open conversation interrupt) to see whether it is still open, and ' +
      '`deps.storage.getRun(run.runId)` polls the new run\'s status after the insert; when the old run has ended, ' +
      'its metadata is deliberately NOT carried over (the scope and owner come from the thread, and a new ' +
      'channel run must not inherit an old run\'s decisions).',
  },

  // ── Other fresh creators (runStarter, agent-deployments and createEvalRun DO load a run) ──
  'host/runStarter.ts': {
    source: 'FRESH',
    why:
      'The shared starter composes `stripReservedRunMetadata(input.metadata)` + launchResolved from its CALLER. ' +
      'Its `storage.getRun(input.runId)` calls are the deterministic-run-id idempotency check (before and after ' +
      'the insert race; they return an existing id, never build metadata) and, with `inheritFromRunId`, ' +
      '`storage.getRun(input.inheritFromRunId)` loads the tenant-checked parent row, from which ONLY the keys registered in ' +
      '`host/inheritedRunMetadata.ts` are projected (as in `executor/subWorkflowDispatcher.ts`) — never the parent ' +
      'metadata blob, so the new run resolves its own frozen decisions.',
  },
  'host/triggerIngestionService.ts': {
    source: 'FRESH',
    why: 'Ingestion builds the run metadata from the inbound delivery envelope.',
  },
  'host/workforceService.ts': {
    source: 'FRESH',
    why: 'Demo-seed history rows are SYNTHESISED by generateWorkforceHistory from a deterministic seed; there is no source run to copy.',
  },
  'host/workforceEval.ts': {
    source: 'FRESH',
    why: 'Bare `storage.insertRun` for a synthesised eval row; its metadata is composed in place.',
  },
  'features/agent-deployments/service.ts': {
    source: 'FRESH',
    why:
      'ADR 1005 deployment-management run (RFC 0254 §D): bare `storage.insertRun` with metadata composed in place ' +
      'from the transition request (agentId, version, transition). Its two `storage.getRun` reads gate the transition — ' +
      '`storage.getRun(storedRunId)` checks the cited eval run\'s verdict (`verifyEval`) and ' +
      '`storage.getRun(held.runId)` checks whether a held approval\'s run is still open (`claimPending`) — ' +
      'and neither run\'s metadata is copied. The management run never executes.',
  },
  'host/evals/createEvalRun.ts': {
    source: 'FRESH',
    why:
      'ADR 0889 eval run: metadata (`eval`, tags, caller metadata) is composed here from the request and the ' +
      'resolved suite. `storage.getRun(id)` loads the baseline run only to validate it (same tenant, a ' +
      'completed eval run whose `evalSummary.suiteId` matches); only its runId is recorded as ' +
      '`eval.baselineRunId`, never its metadata. `storage.getRun(run.runId)` re-reads the run just inserted ' +
      'to hand to the runner, after the insert.',
  },
  // ADR 1099 D5 — moved from host/anonymousActor.ts with the turn it creates.
  'host/scopedToolTurn.ts': {
    source: 'FRESH',
    why:
      'Bare `storage.insertRun` (ADR 0604 TOCC-1, recorded not fixed) with the lane\'s own metadata: the anon ' +
      'lane passes `{ principalKind, anonPrincipal }`, the collaborator lane `{ collabPrincipal, grantId, resource }`. ' +
      'Deliberately bypasses the seam, so it has no decision to inherit OR to freeze.',
  },
  'routes/anonSurfaceSeam.ts': {
    source: 'FRESH',
    why: 'The anon-surface seam composes its own run metadata; bare insertRun for the same reason as anonymousActor.',
  },
  'host/kanbanTriggerDelivery.ts': {
    source: 'FRESH',
    why: 'The shared card-trigger delivery adapter composes `launchResolved` plus the board/card transition attribution from the triggering card and resolved board/roster. It reads no source run and never copies another run metadata blob; moving this responsibility out of routes/kanban.ts preserves the one trigger bridge without changing its fresh-origin provenance.',
  },
  'features/workflow-author/routes.ts': {
    source: 'FRESH',
    why: 'The AI-authoring draft run is created from the draft request through buildRunRecord.',
  },
  'features/creative-briefs/routes.ts': {
    source: 'FRESH',
    why: 'The brief-render run is created from the brief request through buildRunRecord.',
  },
  'routes/testSeam.ts': {
    source: 'FRESH',
    why: 'The conformance test seam inserts purpose-built rows whose metadata is written literally in place.',
  },
};

function walk(d: string): string[] {
  return readdirSync(d).flatMap((e) => {
    const f = join(d, e);
    return statSync(f).isDirectory() ? walk(f) : f.endsWith('.ts') ? [f] : [];
  });
}

/**
 * CODE ONLY. Every assertion below greps for a CALL, and the H1 fix ships a
 * 20-line comment that names `derivedFromRun: true` in prose — so an
 * un-stripped read would let the docblock satisfy the gate after the argument
 * was deleted. MEASURED: the first draft of this file was green under exactly
 * that sabotage.
 */
const src = (f: string): string => stripComments(readFileSync(join(SRC, f), 'utf8'));

/** Every non-test file that INSERTS a run — through the seam or around it. */
const creators = walk(SRC)
  .filter((f) => !f.includes('__tests__'))
  .filter((f) => {
    const s = readFileSync(f, 'utf8');
    return /insertRunWithStartContext\s*\(/.test(s) || /\.insertRun\s*\(/.test(s);
  })
  .map((f) => f.slice(SRC.length + 1))
  .filter((f) => !f.startsWith('storage/'));

/** Leg 2 — derived from the source, never declared: does this file also LOAD a run? */
const loadsExistingRun = (f: string): boolean => /loadOwnedRun\s*\(|\.getRun\s*\(|\bgetRun\s*\(/.test(src(f));
/** The same calls, capturing the identifier, so leg 2 can require the `why` to name each one. */
const RUN_READ_CALL = /\b(loadOwnedRun|getRun)\s*\(/g;

/** Leg 3 — the heuristic copy fingerprint (see the header for its blind spot). */
const COPY_FINGERPRINT = /\.\.\.\s*\(*\s*(?:source|src|parent|prior|previous|prev|original|orig)\w*\.metadata\b/i;

describe('ADR 0604 H1 — every run-creation site declares where its metadata came from', () => {
  it('found the creators at all (anti-vacuity)', () => {
    // A renamed seam or a broken walk returns [] and makes every loop below
    // vacuously green — the exact shape of gate this repo has been burned by.
    expect(creators).toContain('routes/runs.ts');
    expect(creators).toContain('routes/workflowDebug.ts');
    expect(creators).toContain('host/scopedToolTurn.ts'); // a bare-insertRun lane (ADR 1099 D5: moved from anonymousActor.ts)
    // MEASURED 2026-10-22 at 2404797bf: 26 creators (was asserted >= 20, far below
    // the truth); 28 at d5b98aafaa (w115). A floor at the measured count catches a
    // walk that silently loses files.
    expect(creators.length).toBeGreaterThanOrEqual(26);
  });

  it('NO unclassified creator — a new run-creation path must fail here', () => {
    const unclassified = creators.filter((f) => !(f in CLASSIFIED));
    expect(
      unclassified,
      'a new run-creation site appeared. Add a row to CLASSIFIED answering "where does this run\'s ' +
        'metadata come from?": FRESH (composed here) or COPIED_FROM_RUN (a copy of an existing run\'s ' +
        'blob — then it MUST pass `derivedFromRun: true`, or an absent frozen decision is silently ' +
        're-resolved against live config).',
    ).toEqual([]);
  });

  it('the classification is not stale — every row still inserts a run', () => {
    for (const f of Object.keys(CLASSIFIED)) {
      expect(creators, `${f} is classified but no longer creates a run — remove the row`).toContain(f);
    }
  });

  it('every COPIED_FROM_RUN site passes derivedFromRun: true', () => {
    const copiers = Object.entries(CLASSIFIED).filter(([, v]) => v.source === 'COPIED_FROM_RUN');
    expect(copiers.length, 'the loop below is vacuous with no copier rows').toBeGreaterThanOrEqual(2);
    for (const [f] of copiers) {
      expect(
        src(f),
        `${f} copies another run's metadata but never passes derivedFromRun: true — an ABSENT frozen ` +
          'decision will be re-resolved against live config, which is the ADR 0604 §D1 defect.',
      ).toMatch(/derivedFromRun:\s*true/);
    }
  });

  it('no FRESH site passes derivedFromRun (the flag and the row cannot disagree)', () => {
    for (const [f, v] of Object.entries(CLASSIFIED)) {
      if (v.source !== 'FRESH') continue;
      expect(src(f), `${f} is classified FRESH but passes derivedFromRun — one of the two is wrong`)
        .not.toMatch(/derivedFromRun:\s*true/);
    }
  });

  it('a FRESH site that ALSO loads a run must explain why the loaded metadata does not flow in', () => {
    // The derived leg. This is where the defect can actually live, and the row
    // is only worth having if it forces the judgment rather than the paperwork.
    const risky = creators.filter((f) => CLASSIFIED[f]?.source === 'FRESH' && loadsExistingRun(f));
    // MEASURED 2026-10-22 at 2404797bf: 11 FRESH creators also load a run (was asserted >= 6);
    // 13 at d5b98aafaa (w115). A length check alone was paperwork, not judgment: it
    // passed the two rows corrected in w115 (runStarter, agent-deployments), whose
    // prose said they read no run. So (owner decision TST-NZZ-4, 2026-11-18) the
    // `why` must also NAME every run-read call this file makes (`getRun`,
    // `loadOwnedRun`), derived from the source below, so it is about the read found.
    expect(risky.length, 'derivation broke: no FRESH creator reads a run, which cannot be true').toBeGreaterThanOrEqual(11);
    for (const f of risky) {
      const why = CLASSIFIED[f]!.why;
      expect(
        why.length,
        `${f} both loads an existing run and creates one, and is classified FRESH. Its \`why\` must say ` +
          'what the loaded run is read FOR and why its metadata does not reach the new run.',
      ).toBeGreaterThan(120);
      const reads = [...new Set([...src(f).matchAll(RUN_READ_CALL)].map((m) => m[1]!))].sort();
      expect(reads.length, `${f}: loadsExistingRun matched but no read call was extracted`).toBeGreaterThan(0);
      expect(
        reads.filter((r) => !why.includes(r)),
        `${f} reads a run through these calls, but its \`why\` never names them. Say what each read is FOR.`,
      ).toEqual([]);
    }
  });

  it('leg 3 — no FRESH site carries the copy fingerprint', () => {
    const flagged = creators.filter((f) => CLASSIFIED[f]?.source === 'FRESH' && COPY_FINGERPRINT.test(src(f)));
    expect(
      flagged,
      'this file spreads a source/parent run\'s `.metadata` but is classified FRESH. Either the row is ' +
        'wrong (make it COPIED_FROM_RUN and pass derivedFromRun) or the spread is not a run copy — say ' +
        'which in the `why`.',
    ).toEqual([]);
  });

  it('leg 3 is not vacuous — the fingerprint DOES fire on the known copiers', () => {
    // A fingerprint that matches nothing would make the assertion above pass
    // forever. Prove it can see the two sites we already know about.
    for (const f of ['routes/runs.ts', 'routes/workflowDebug.ts']) {
      expect(COPY_FINGERPRINT.test(src(f)), `the copy fingerprint no longer matches ${f}`).toBe(true);
    }
  });
});
