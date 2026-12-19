/**
 * ADR 0439 — feature-dependency graph integrity.
 *
 * ADR 0194's `dependsOn` graph is enforced as a DISABLE-LOCK (a feature cannot be
 * turned off while an enabled feature hard-depends on it). Features also couple by
 * DIRECT IMPORT, and those edges are invisible to the graph. A full static scan
 * found 184 cross-feature import edges with only 19 declared.
 *
 * The naive conclusion — "declare the other 165" — is WRONG, and this file encodes
 * why, so nobody re-derives it:
 *
 *  - 70 edges point at ALWAYS-ON substrate. `features/types.ts` is explicit: "A dep
 *    that is always-on substrate (no `toggleDefault`) is always satisfied and never
 *    blocks." Declaring those adds a lock that can never fire.
 *  - `dependsOn` is not documentation. Every edge ALSO closes the white-label
 *    composer's selection (`BundleShopPage.tsx` → `composed.autoRequired`) and must
 *    keep `core` dependsOn-closed (`gen-distribution.mjs` — a core→non-core edge is
 *    a BUILD ERROR). Under ADR 0419 the same catalog drives what a tenant BUYS, so
 *    a stray edge silently widens a paid bundle.
 *  - An import edge is not a hard dep. Toggles are RUNTIME. A caller only breaks if
 *    the target REFUSES when off — and the audited targets (`documents`, `entities`,
 *    `territories`) do not gate their service layer at all; only their routes 404.
 *    So the callers keep working, and a lock would be fiction.
 *
 * Hence: no new edges were declared. What IS enforced here are the invariants that
 * caught real bugs, plus a ratchet so the gap cannot silently widen.
 *
 * CORRECTED 2026-11-07 (grade-tests wave 92, TST-GUB-1): "184 edges, 19 declared" is
 * the ADR 0439 snapshot. Measured on 5161aec5e: 129 features, 16 declared edges, 0
 * phantom locks, 4 declared always-on deps, and 115 undeclared→toggleable edges against
 * the ratchet's `<= 122`. The ratchet therefore carries 7 edges of SLACK (the KickTodo
 * exit, ADR 1031, removed edges and the bound was not lowered), so up to 7 new
 * undeclared edges pass unnoticed today. Lowering it is a human decision (TST-GUB-H1);
 * so is skipping `import type` edges (TST-GUB-H2).
 *
 * Sabotage-witnessed (wave 92): an undeclared-import dep in csm reds the phantom-lock
 * case; `crm dependsOn email` reds the cycle case; a dangling id reds the dangling and
 * phantom cases. One new undeclared edge does NOT red the ratchet (the slack above).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname, relative, sep } from 'node:path';
import { BACKEND_FEATURES } from '../src/features/index.js';

const FEATURES_DIR = join(import.meta.dirname, '../src/features');
/** ADR 1031: an adopter's feature packages live here (empty in this repo, populated
 *  downstream). Without it every adopter `dependsOn` reads as a phantom lock,
 *  because the walk finds no source for the feature at all. */
const ADOPTER_FEATURES_DIR = join(import.meta.dirname, '../src/adopter/features');
const ROOTS = [FEATURES_DIR, ADOPTER_FEATURES_DIR];
const isAdopter = (id: string): boolean => existsSync(join(ADOPTER_FEATURES_DIR, id));

const featureIds = new Set(BACKEND_FEATURES.map((f) => f.id));
const declared = new Map<string, string[]>(BACKEND_FEATURES.map((f) => [f.id, [...(f.dependsOn ?? [])]]));
const isAlwaysOn = (id: string): boolean => !BACKEND_FEATURES.find((f) => f.id === id)?.toggleDefault;

/** Every non-test .ts under a feature dir. */
function sources(featureId: string): string[] {
  const root = ROOTS.map((r) => join(r, featureId)).find((p) => existsSync(p));
  if (!root) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) { if (e !== '__tests__') walk(p); continue; }
      if (e.endsWith('.ts') && !e.endsWith('.test.ts')) out.push(p);
    }
  };
  walk(root);
  return out;
}

/**
 * Real cross-feature import edges A→B. Covers BOTH static `from '../b/x.js'` and
 * dynamic `await import('../b/x.js')` — 10 edges exist ONLY dynamically, so a
 * static-only scan under-reports and would give a false all-clear.
 */
function importEdges(): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>();
  for (const a of featureIds) {
    const targets = new Set<string>();
    for (const file of sources(a)) {
      const src = readFileSync(file, 'utf8');
      // RESOLVE the specifier against the importing file rather than matching a
      // fixed `../` depth. The previous regex only saw `from '../<feature>/'`,
      // i.e. files sitting DIRECTLY in a feature dir — so every import from a
      // subdirectory (`features/a/domain/x.ts` → `'../../crm/…'`) was invisible.
      // 19 features have subdirectories, and real edges (commerce/ucp→users,
      // commerce/ucp→billing, territories/entities→crm) were being under-reported,
      // which is a false all-clear on exactly the coupling this test polices.
      for (const m of src.matchAll(/(?:from\s*|import\s*\(\s*)['"](\.[^'"]*)['"]/g)) {
        const resolved = resolve(dirname(file), m[1]!);
        // Owner = the first path segment under whichever feature root holds the
        // target. An adopter feature reaches first-party ones as
        // `../../../features/<b>/…` and its siblings as `../<b>/…`.
        const rel = ROOTS.map((r) => relative(r, resolved)).find((x) => !x.startsWith('..'));
        if (rel === undefined) continue; // outside both roots — host, storage, …
        const b = rel.split(sep)[0];
        // Only sibling FEATURE dirs; shared seams live directly in features/
        // (types.js, featureRoute.js, index.js, …) and are not feature coupling.
        if (b && b !== a && featureIds.has(b)) targets.add(b);
      }
    }
    edges.set(a, targets);
  }
  return edges;
}

describe('ADR 0439 — feature dependency graph integrity', () => {
  const edges = importEdges();

  it('every DECLARED dependency is backed by a real import (no phantom locks)', () => {
    // This is the check that caught `kicktodo-community` declaring `kicktodo-creator`
    // with no import of it (the only textual match was a KV namespace string), while
    // NOT declaring `kicktodo-commerce`, which it does import. A declared-but-unused
    // dep locks a feature the package does not need.
    const stale: string[] = [];
    for (const [a, deps] of declared) {
      for (const b of deps) {
        if (!edges.get(a)?.has(b)) stale.push(`${a} declares dependsOn '${b}' but never imports it`);
      }
    }
    expect(stale, stale.join('\n')).toEqual([]);
  });

  it('an always-on DECLARED dependency is allowed, and recorded as a deliberate choice', () => {
    // A first draft FAILED on any declared dep targeting always-on substrate, on the
    // grounds that such a lock can never fire (types.ts: "always satisfied and never
    // blocks"). That rule was WRONG for this codebase, and the disagreement is worth
    // keeping visible rather than silently resolving:
    //
    //   `kicktodo-core` declared `goals` — always-on, core tier — with an explicit
    //   rationale ("the dependency is real: the enrollment saga creates one ADR 0412
    //   goal per enrollment. Declaring it is free... and records the relationship").
    //   (CORRECTED 2026-11-07: kicktodo-core left with ADR 1031; the same reasoning
    //   holds for the 4 always-on declared deps measured on 5161aec5e.)
    //
    // (CORRECTED 2026-12-11, core-shrink Wave 1: `goals` left core for the `agents`
    // bundle; a dependent's `dependsOn` now makes the closure pull it in.)
    // That reasoning holds: `goals` is core, so it is in every distribution and the
    // composer closure cost is exactly zero, while the declaration documents a real
    // runtime relationship. So this is a STYLE choice the project has already made,
    // not a defect — and a test has no business overruling a documented decision by
    // another author. What IS enforced is the check above: a declared dep must be
    // backed by a real import. That is what caught the genuine bug
    // (`kicktodo-community → kicktodo-creator`, declared with no import at all).
    const alwaysOnDeps = [...declared].flatMap(([a, deps]) =>
      deps.filter((b) => featureIds.has(b) && isAlwaysOn(b)).map((b) => `${a} → ${b}`),
    );
    // The allowance must actually be exercised by the real catalog (a classifier that
    // never saw an always-on dep would make this case, and the ratchet's exclusion of
    // substrate edges, silently mean nothing), and every allowed dep must still be
    // import-backed. The second half overlaps case 1 (TST-GUB-H3, kept by ruling).
    expect(alwaysOnDeps.length, 'the allowance is exercised by the real catalog (4 measured on 5161aec5e)').toBeGreaterThan(0);
    const unbacked = alwaysOnDeps.filter((e) => {
      const [a, b] = e.split(' → ');
      return !edges.get(a!)?.has(b!);
    });
    expect(unbacked, 'an allowed always-on dep must still be import-backed').toEqual([]);
  });

  it('the DECLARED graph is acyclic', () => {
    // A cycle would not hang (computeDisableBlockers is one-hop) — it would silently
    // make every feature in it permanently mutually undisableable. The real IMPORT
    // graph already has 16 cycles, so this is a live hazard, not a theoretical one.
    const colour = new Map<string, number>(); // 0=open 1=closed
    const found: string[] = [];
    const visit = (id: string, path: string[]): void => {
      if (colour.get(id) === 1) return;
      if (colour.get(id) === 0) { found.push([...path.slice(path.indexOf(id)), id].join(' → ')); return; }
      colour.set(id, 0);
      for (const dep of declared.get(id) ?? []) visit(dep, [...path, dep]);
      colour.set(id, 1);
    };
    for (const id of declared.keys()) visit(id, [id]);
    expect(found, `declared dependency cycle(s):\n${found.join('\n')}`).toEqual([]);
  });

  it('every DECLARED dependency resolves to a registered feature', () => {
    const dangling: string[] = [];
    for (const [a, deps] of declared) {
      for (const b of deps) if (!featureIds.has(b)) dangling.push(`${a} → ${b} (not a registered feature)`);
    }
    expect(dangling, dangling.join('\n')).toEqual([]);
  });

  it('the undeclared-edge gap does not silently widen (ratchet)', () => {
    // The undeclared edges are DEBT, not a target: most are onto always-on substrate
    // (correctly undeclared), and the rest sit in a cycle cluster where a declaration
    // would deadlock the CRM/commerce group. Rather than an allowlist of 165 lines
    // nobody reads, ratchet the COUNT: new coupling is allowed, but it must be
    // NOTICED. The bound is the exact current value — slack would let drift
    // accumulate silently, which is the failure this whole ADR is about.
    // (CORRECTED 2026-11-07: measured 115 on 5161aec5e, so the bound below is NOT the
    // exact value today; it has 7 of slack. Lowering it is TST-GUB-H1.) If a
    // legitimate new import trips this, raise the number IN THE SAME COMMIT and say
    // why; if you remove coupling, lower it so the ratchet keeps holding.
    // FIRST-PARTY edges only. This number is measured in openwop-app, where the
    // adopter root is empty; an adopter's own undeclared edges are its debt, not
    // growth in this repo's graph, and counting them here would turn every adopter
    // tree red on a number it cannot change. The integrity cases above DO cover
    // adopter features (phantom locks, cycles, dangling ids).
    const undeclaredOntoToggleable = [...edges].filter(([a]) => !isAdopter(a)).flatMap(([a, targets]) =>
      [...targets].filter((b) => !isAlwaysOn(b) && !(declared.get(a) ?? []).includes(b)).map((b) => `${a}→${b}`),
    );
    // 84 → 85 (ADR 0488 P1, 2026-07-25): `tutorials → entities`. The tutorials
    // narrative moved into the entities content KERNEL (ADR 0408 made it the
    // app's single content store), so the read edge is the point of the change,
    // not an accident. Deliberately left UNDECLARED for the reason this file
    // already documents: `dependsOn` is a disable-LOCK, and entities does not
    // gate its service layer — a lock would be fiction. The off case is handled
    // by ADR 0488 D3's seed floor (`tutorialsService.ts`), which degrades the
    // reader to the shipped copy instead of breaking it, and is tested by
    // `tutorials-service.test.ts` § "the degraded-mode floor".
    // 85 → 90 (ADR 0541, 2026-08-11): the count rose because DETECTION improved,
    // NOT because coupling grew. `importEdges` matched a fixed `from '../<feature>/'`
    // depth, so it only saw files sitting directly in a feature dir — every import
    // from a SUBDIRECTORY was invisible, and 19 features have subdirectories. The
    // scan now resolves each specifier against the importing file. The five newly
    // visible edges (commerce→billing, commerce→analytics, commerce→email,
    // commerce→entities, from `commerce/ucp/*`) are pre-existing and were being
    // under-reported — a false all-clear on exactly the coupling this test polices.
    // No edge was added by this change; `job-search→crm` is DECLARED and so does
    // not count here.
    expect(
      undeclaredOntoToggleable.length,
      `undeclared→toggleable edges:\n${undeclaredOntoToggleable.sort().join('\n')}`,
    // 90 → 91 (ADR 0542 P1, 2026-08-11): `job-search → entities`. The job
    // listing is a system-type façade on the entities KERNEL (ADR 0409/0410
    // precedent), so the edge is the point of the design, not an accident.
    // Deliberately left UNDECLARED: `dependsOn` is a disable-LOCK, and the
    // entities SERVICE layer has no toggle gate — the architect review confirmed
    // this by reading `putSystemEntity`, which never consults it. A lock would
    // be fiction, exactly the tutorials→entities precedent recorded above.
    // 91 → 92 (UX_UPGRADE-projects R2 PRJ2-B2, 2026-08-11): `projects →
    // notebooks`. A notebook IS a project (`facet:'notebook'`) whose bound KB
    // collection is EXCLUSIVE to it, and only `deleteNotebook` deletes that
    // collection — so `DELETE /projects/:id` was stranding the whole ingested
    // corpus under a confirm reading "cannot be undone". The delegation is the
    // point of the fix. It sits at the ROUTE because `notebooksService` already
    // imports `projectsService`; calling the other way in the service layer
    // would be a cycle. Deliberately left UNDECLARED for the reason above:
    // `dependsOn` is a disable-LOCK, and with notebooks OFF no notebook-facet
    // project can be created, so the branch is vacuous rather than broken —
    // while a lock would wrongly make notebooks undisableable.
    // 92 → 95 (CMNT-2, 2026-08-19): `cms → comments`, `kb → comments`,
    // `priority-matrix → comments`. Deleting a cms page, a kb collection or a
    // priority idea left its comment threads behind — parentless rows that
    // outlived the thing they discussed, on 3 of the 6 commentable resource
    // types. Each deleter now prunes its own threads, so the edge is the point
    // of the fix, exactly as in the projects→notebooks entry above.
    // All three are DYNAMIC imports, and that is load-bearing rather than
    // stylistic: `commentsService` statically imports `priorityMatrixService`
    // for its resource resolver (`commentsService.ts:22`), so a static call
    // back would close a real cycle — the hazard the notebooks entry names.
    // The dynamic import is annotated at each call site with that reason.
    // Deliberately left UNDECLARED for the standing reason: `dependsOn` is a
    // disable-LOCK, and with comments OFF there are no threads to prune, so the
    // branch is vacuous rather than broken — while a lock would wrongly make
    // comments undisableable by three unrelated features.
    // 95 → 96 (ADR 0603 §4 / `PODU-1`, 2026-08-23): `podcasts → documents`. The
    // public episode page had NO text alternative for its audio (WCAG 2.1
    // SC 1.2.1, Level A) — and the transcript already existed, as an ADR 0053
    // Document written by `feature.podcasts.nodes.transcript`. Reading it is the
    // point of the fix. The alternative — copying the transcript into the podcasts
    // store so the read stays in-feature — is the parallel-store defect this repo's
    // no-parallel-architecture law exists to prevent, and it would put the same
    // text in two places with no reconciler. A STATIC import is safe here:
    // `documentsService` does not import podcasts, so no cycle exists (contrast the
    // CMNT-2 entries above, which had to go dynamic for exactly that reason).
    // Precedent: `notebooks/notebooksService.ts:41-44` reads `documentsService`
    // directly and says so in a comment.
    // Deliberately left UNDECLARED for the standing reason: `dependsOn` is a
    // disable-LOCK, and a lock would wrongly make documents undisableable by
    // podcasts. The off case DEGRADES rather than breaks, in both directions.
    //
    // CORRECTED 2026-08-23 (`M1`, ADR 0603 R1) — this justification was FACTUALLY
    // WRONG in both of its halves, and the conclusion it supports was resting on
    // behaviour the code did not have. It used to read: "with documents off, the
    // transcript node's `writeDocument` already returns '' … an episode whose ref
    // was recorded while documents was ON still resolves, because the service layer
    // has no toggle gate."
    //   1. `writeDocument` returned `''` only when the surface was ABSENT. A
    //      DISABLED toggle does not remove the method — `host/featureSurfaces.ts`
    //      WRAPS it and throws `host_capability_disabled` per call — so the awaited
    //      call REJECTED, the node threw, and `failEpisode` never ran. The cited
    //      test pinned the MISSING-REF case, not the documents-OFF case, which was
    //      unpinned entirely. The node now catches exactly that code and returns
    //      `''`, which is what this comment always claimed.
    //   2. "still resolves … no toggle gate" was true and was a DEFECT, not a
    //      degradation: a tenant that disabled `documents` still had its document
    //      content served on an UNAUTHENTICATED, `public`-cached route, bypassing
    //      the gate whose stated purpose is that a feature's data is not read for a
    //      tenant that disabled it. `getPublicEpisodeTranscript` now resolves the
    //      `documents` toggle itself (the `features/strategy/routes.ts` precedent).
    // Both directions are now genuinely honoured, and both are PINNED:
    // `test/podcasts-generation-pipeline.test.ts` § "M1 — a DISABLED `documents`
    // toggle degrades" and `test/podcasts-public-transcript.test.ts` § "`M1`
    // -elevated" / "an episode with NO transcript". The UNDECLARED conclusion is
    // unchanged and still correct — a disable-lock is the wrong instrument for a
    // soft, degrading read — but it now rests on measured behaviour.
    // Considered and rejected: inverting these to a `hostEventDispatcher`
    // subscription so comments listens for deletions instead. It is the tidier
    // graph, but the ADR 0208 runless-event seam is fire-and-forget, and a
    // dropped event here means a permanently orphaned thread with no retry —
    // trading 3 documented soft-read edges for silent data residue. Revisit if
    // the deletion seam ever gains delivery guarantees.
    // 96 → 97 (ADR 0648 D2, 2026-09-10): `crm → consent`. The public-form CRM sink
    // now probes `consent/consentService.isErasureTombstoned` before creating a
    // contact, so an anonymous submit can no longer resurrect a DSAR-erased subject
    // (FRMCD-1 — the first cut checked suppression only, and no erasure path writes
    // a suppression row). Deliberately left UNDECLARED for this file's own reason:
    // `dependsOn` is a disable-LOCK, and the tombstone store is written by
    // `deleteSubject` regardless of the `consent` toggle — a lock would be fiction,
    // and a consent-off tenant must not lose CRM. The read is fail-safe: an
    // unreadable store records `suppression_unreadable`, never a created contact.
    // 97 → 98 (ADR 0864 D2, 2026-10-09): `access-hub → voice`. The `/access`
    // summary reports the Voice section's on/off by calling the SAME reader its
    // `/voice/realtime/capability` route uses (`readRealtimeProvider`), so the
    // count can never disagree with the panel — the edge is the point of D2.
    // Deliberately left UNDECLARED for the standing reason: `dependsOn` is a
    // disable-LOCK, and access-hub is always on. With voice OFF the reader's own
    // `requireFeatureEnabled` refuses and the summary OMITS the section (never
    // reports it), pinned by `access-hub-summary-route.test.ts`'s omission legs.
    // 98 → 99 (ADR 0877 D1, 2026-10-12): `commerce → commerce-connect`. The
    // storefront's charge gate (`commerce-connect/storefrontSettlement.ts`) reads
    // the tenant's seller row and the storefront fee: who may take live money is
    // ONE resolver, and it lives with the Connect account it routes to — the edge
    // is the point of the decision. DECLARED as `recommends` (advisory, ADR 0194
    // P5), deliberately NOT `dependsOn`: that is a disable-LOCK, and with
    // commerce-connect OFF the resolver answers `demo` (no charge) — the store
    // works, it just cannot take live money, which is the user's decision for an
    // unconnected tenant. A lock would wrongly make commerce-connect
    // undisableable for every store. The off-leg is pinned by
    // `adr0877-live-checkout-eligibility.test.ts` ("toggle is OFF falls back to demo").
    // 99 → 100 (ADR 0941 P1, 2026-10-20): `campaign-orchestration → commerce`.
    // A campaign's `productRefs[]` are validated against the product on PATCH and
    // listed on the campaign's links read, and a product delete detaches the ref
    // through the commerce `onProductDeleted` seam — the edge is the point of D3.
    // Deliberately left UNDECLARED for the standing reason: `dependsOn` is a
    // disable-LOCK, and campaigns must not make commerce undisableable. With
    // commerce OFF the PATCH refuses product refs (`requireFeatureEnabled`) and
    // the links read reports the section `unavailable: feature_off`, pinned by
    // `adr0941-p1-campaign-links.test.ts` ("a feature that is off as unavailable").
    // 100 → 103 (ADR 0941 P2, 2026-10-20): `campaign-orchestration → email`,
    // `→ campaign-studio` and `→ campaign-ops`. The campaign's links read lists
    // each child that points up at it (email sends, plan links, ops assets)
    // through the child's owner — the back-link read is the point of P2.
    // Deliberately left UNDECLARED for the standing reason: `dependsOn` is a
    // disable-LOCK, and a campaign must not make any of the three undisableable.
    // With one OFF its section reports `unavailable: feature_off` and is never
    // read, pinned by `adr0941-p2-back-links.test.ts` ("… OFF, its links section
    // is unavailable, never read").
    // 103 → 104 (ADR 0922 P0b, 2026-10-19): `campaign-ops → email`. The email-draft
    // destination IS an ADR 0905 template version, read and written through the
    // email service (ADR 0922 D5: no second draft store), so the edge is the point
    // of the design. DECLARED as `recommends`, deliberately NOT `dependsOn`: a lock
    // would make email undisableable for every agency, and with email OFF the
    // adapter refuses `destination_unavailable` while CMS assets keep working.
    // The off-leg is pinned by `campaign-ops-email-adapter.test.ts`.
    // 104 → 107 (ADR 0948 P0, 2026-10-20): three read edges, each the point of a
    // decision, all left undeclared (a `dependsOn` lock would make a sibling
    // undisableable; each reader is vacuous-when-off):
    //  - `funnels → campaign-orchestration`: a funnel's `campaignId` must name a
    //    campaign of the SAME org (D1). A plain store read: it does not consult the
    //    campaigns toggle, and an unlinked funnel works exactly as before.
    //  - `funnels → commerce-connect`: the client-settlement publish guard (D8,
    //    David #5038) asks the ONE settlement resolver, never re-derives the lane.
    //  - `commerce → funnels`: a public checkout that names a funnel step sells
    //    only what that step offers (D2). A plain store read (no toggle check): with
    //    funnels off no funnel page serves, so a funnel-ref checkout can only come
    //    from an old link, and it still sells only what the step offered. Without a
    //    funnel ref the plain storefront is unchanged.
    // 107 → 110 (ADR 0957 P0, 2026-10-20): `campaign-ops → campaign-connectors`,
    // `→ campaign-intel`, `→ email`, `→ campaign-orchestration`. A client report
    // is a frozen copy of numbers those features already compute (D1, "reporting
    // adds no metric math"): `kpiSummary`, `buildAttribution`, `engagementStats`
    // (after `getCampaign` proves the email campaign is the client's), and the
    // campaign lookup that proves a named campaign is the client's. All are lazy
    // reads, called only when a section of that kind runs. Left UNDECLARED for
    // the reason above: source reads check their live feature gates, so a
    // `dependsOn` lock would make optional source features undisableable.
    // 110 → 111 (ADR 0956 D5, 2026-10-20): `campaign-brief → campaign-intel`. The
    // brief surface's `trackedUrl` lints the stamped link against the client org's
    // UTM policy, which campaign-intel owns. Deliberately left UNDECLARED for the
    // standing reason: `dependsOn` is a disable-LOCK, and with campaign-intel OFF
    // `trackedUrl` checks `resolveOne` first and returns the link UNLINTED (no
    // policy read), so existing publishes are not newly blocked. The off-leg is
    // pinned by `adr0956-utm-governance.test.ts` ("unlinted while campaign-intel is off").
    // Other open PRs raise this count too; the train re-derives it.
    // 111 → 112 (ADR 0956 D6, 2026-10-20): `campaign-intel → funnels`. The AdMap
    // resolves an ad's landing page to the funnel steps that render it
    // (`listFunnels`, read through the owning service). Deliberately left
    // UNDECLARED for the standing reason: `dependsOn` is a disable-LOCK, and with
    // funnels OFF AdMap does not read the retained funnel rows; a landing page
    // resolves to its CMS page with no funnel steps. The off-leg is tested.
    // 112 → 113 (ADR 0944 P2, recovery measured 2026-10-25): campaign-ops
    // reads documents for approved client decisions. KB, projects and the
    // team-intent-ledger are always-on and add no toggleable edge; brand was
    // already recommended. Source access is checked before materialization
    // and on every frozen read; no disable lock. Exact measured count = 113.
    // 113 → 114 (ADR 0924 D5 P1, 2026-10-19, rebased 2026-10-25): `sharing →
    // campaign-ops`. The client approver link is a sharing `campaign_approval`
    // resolver, because ADR 0448 D3 puts every link-shaped capability in a sharing
    // resolver and never in a token store of its own. A resolver row imports its
    // owner's validate/load hooks (the `sign_request` → crm precedent). The import
    // is STATIC and safe: campaign-ops reaches sharing only through dynamic
    // imports, so no cycle. Deliberately left UNDECLARED for the standing reason:
    // `dependsOn` is a disable-LOCK. The resolver's `toggleId`
    // (`campaign-ops-client-portal`) darkens every approval link while campaign ops
    // is off; pinned by `campaign-ops-client-portal.test.ts` ("Turning the portal
    // off darkens the link").
    // 114 → 115 (ADR 0955 D1, recovery measured 2026-10-25, re-measured on main 06f799ce5):
    // campaign-journeys → campaign-ops reads the ONE client owner for enrollment
    // scope and the run's client stamp. The feature already recommends it.
    // Client service reads remain available while its UI is off; declaring a
    // hard dependency would incorrectly lock that UI on. The real enrollment
    // off-leg, including refusal of an absent client, is pinned by
    // adr0955-p0-channel-eligibility.test.ts. No other edge or slack is admitted.
    // Exact measured count on the merge with main 06f799ce5 = 115 (both 114 edges).
    // 115 → 116 (ADR 0952 D6 / P7, measured on the 2026-10-25 integration of the
    // 0952 stack onto 7981e512c): campaign-connectors → commerce. The catalog feed
    // is GENERATED from the one commerce catalog (`listProducts`, no second product
    // store). It is a domain read with its own per-org switch (the feed is off until
    // enabled, and a disabled or rotated feed answers 404); declaring `dependsOn`
    // would lock commerce ON for every connectors tenant. Off-leg (INTWF-1, fixed
    // in the same integration): while the store does not serve (commerce off, or the
    // owner lapsed), the public feed answers 404 and a push refuses `commerce_off`
    // with no call, never an empty feed that would delete the platform catalog;
    // pinned by ads-catalog-feed.test.ts. Exact measured count = 116.
    // 116 → 118 (ADR 0945 D1 + ADR 0946 P0, recovery measured 2026-10-25 on the
    // merge with main 7981e512c, edge lists diffed; re-measured 118 on the merge
    // with main 6e1b8df18 = main's 116 plus exactly these two):
    //  - `creative-briefs → commerce`: grounded creative may depict a product only
    //    from the catalog's own imagery (`resolveProductMedia`). Every entry point
    //    asks `featureAccessRefusal('commerce')` first
    //    (`assertProductGroundedEnabled`); off-leg pinned by
    //    adr0945-p5-read-routes.test.ts ("is refused when commerce is off").
    //  - `campaign-orchestration → creative-briefs`: a variant member's `renderId`
    //    is validated against the creative-briefs render owner. The variant routes
    //    require `creative-briefs` on, so with it off the whole surface 404s;
    //    pinned by adr0946-variant-sets.test.ts ("refuses a render reference when
    //    Creative Briefs is disabled").
    // Both stay UNDECLARED for the standing reason: `dependsOn` is a disable-LOCK.
    // 118 → 121 (ADR 0948 integration, 2026-10-26; measured on the merge with main
    // 7009245df = main's 118 plus exactly these three, all owned by funnels):
    //  - `funnels → campaign-brief` (P3a `generateService`): a blueprint is
    //    generated only from a CONFIRMED brief; a missing brief (feature off or not
    //    found) is the typed `brief_not_found` refusal, never a run.
    //  - `funnels → webinars` and `funnels → crm` (P4a `stepOutcome`): a webinar
    //    step's server-derived outcome reads the marketing event and the CRM
    //    attendance activity. Absent either, the outcome is `undefined` and routing
    //    stays sequential (navigation, not authorization).
    // All three UNDECLARED for the standing reason: `dependsOn` is a disable-LOCK.
    // 121 → 122 (ADR 1024 D2.4, row 73, measured on fl2-73-cdp off main fc536023f):
    //  - `destination-sync → consent`: every egress path checks the subject-erasure
    //    barrier (`isErasureTombstoned`) before a record leaves. A tombstone is written by
    //    erasure, not by the consent FEATURE, and is honoured with the consent toggle off
    //    (the consent module's own precedence puts the tombstone before the toggle), so
    //    the read never depends on consent being on. Off-leg (consent off, subject erased
    //    → still dropped) pinned by adr1024-destination-sync-egress.test.ts D2, which runs
    //    with consent at its default. UNDECLARED for the standing reason: `dependsOn` is a
    //    disable-LOCK, and destination-sync already `recommends` consent.
    // +1 inside the existing slack, bound unchanged (ADR 1115 D1, row 93):
    //  - `podcasts → notebooks`: `podcastsAccess.generateTargetAccess` calls the
    //    notebooks feature's own `notebookAccess` (ADR 1103 D1), so "is this project a
    //    provisioned notebook the caller can read" has one answer for both features.
    //    STATIC and safe: notebooks does not import podcasts. UNDECLARED for the
    //    standing reason: `dependsOn` is a disable-LOCK. Off-leg: with notebooks off,
    //    `POST /episodes`, `/retry` and the `produce` tool refuse typed
    //    (`notebooks_disabled`), pinned by podcasts-episode-access.test.ts.
    // +1 inside the existing slack, bound unchanged (#5928 ask 2):
    //  - `media → entities`: media registers store indexes on `entities/systemIndex.ts`
    //    (the counter + keyset index commerce already uses, ADR 1110) for its per-org
    //    caps and paged lists. It is a library module with no toggle check: it indexes
    //    media's OWN rows in the shared index tables and never reads an entity record,
    //    so it works with the entities feature off. UNDECLARED for the standing reason:
    //    `dependsOn` is a disable-LOCK. Off-leg: media-org-indexed-reads.test.ts runs
    //    the gate and the paged lists with entities at its default toggle.
    //    (Core-shrink S10, ADR 1241: the index moved to `host/contentKernel/`, so this
    //    edge no longer exists and the measured count drops by one; the bound stands.)
    // 122 → 126 (ADR 1241 S4, 2026-12-17): the example-data seeders moved from `host/`
    // into the feature that owns each one, so what a seed reads now counts as that
    // feature's edge. 13 edges appeared and no product code gained an import: the same
    // reads were invisible here while the seeds sat in `host/`. They are:
    // campaign-orchestration → campaign-connectors; cdp →
    // campaign-journeys, destination-sync; commerce → discovery, promotions,
    // recommendations; email → campaign-brief, campaign-orchestration, commerce,
    // documents, entities; strategy → advisory-board, csm. (docs/FEATURE-DEPENDENCIES.md
    // shows two more, campaign-orchestration → creative-briefs and sales-commissions →
    // crm: nested files already had those, which this test counted and the map does not.)
    // UNDECLARED for the standing reason: `dependsOn` is a disable-LOCK, and a seed
    // runs only on an explicit example-data load.
    ).toBeLessThanOrEqual(126);
  });
});
