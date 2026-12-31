/**
 * ADR 1378 D2 — which tutorial, and which phase of it, teaches the page at an
 * address. Pure: no React, no tutorial text. `TutorialHint` is the one caller.
 *
 * An ENTRY is one place one tutorial (or one phase) is offered. Entries come
 * from two sources that never mix:
 *  - the in-tree library: a tutorial's `surfaces` strings (the ADR 0488 D7 rule:
 *    the route or a child of it, dismissed per tutorial; since ADR 0490's
 *    2026-12-26 pass also `*` for one segment and `?key=value` for a tab) and
 *    its `placements`;
 *  - an adopter's declaration (`adopterTutorials.ts`), which carries the title
 *    and step ids itself so the hint never loads the adopter's tutorial text.
 *
 * Several entries can match one address. The most specific is the primary:
 *
 *   exact path  >  pattern with a query  >  pattern  >  a page under a path
 *
 * and a query or fragment (`hash`) match outranks the same kind of match
 * without one. Ties go to the
 * path with more fixed segments, then to declaration order.
 */
import { matchPath } from 'react-router-dom';
import type { TutorialData, TutorialPlacement } from './tutorialTypes.js';

export interface HintEntry extends TutorialPlacement {
  tutorialId: string;
  /** Shown in the hint: the phase's title for a phase entry, else the tutorial's. */
  title: string;
  /**
   * What a dismissal remembers. A `surfaces` string keeps the ADR 0488 D7 rule
   * (the bare tutorial id: one dismissal covers every route the tutorial
   * teaches). Every other entry is remembered by itself, as `p:<key>`.
   */
  dismissKey: string;
  /** A `surfaces` string: matched by the D7 rule and never listed under "more". */
  legacy: boolean;
  /** Finished when every one of these step ids is done. */
  stepIds?: readonly string[];
  /** `surfaces` strings only: finished when this many steps are done (the D7 rule). */
  stepTotal?: number;
}

/** A declared surface: a placement plus what the hint needs without the text. */
export interface DeclaredSurface extends TutorialPlacement {
  tutorialId: string;
  /** The hint's wording for this place: the phase's title, or the tutorial's. */
  title: string;
  /**
   * What a dismissal remembers; defaults to the tutorial, phase, path and query.
   * Give two entries the same key (a page's own id, say) to have one dismissal
   * cover both.
   */
  key?: string;
  /** The steps this place teaches. All done: the hint is not offered here. */
  stepIds?: readonly string[];
}

// Three apart, so a query and a fragment together (+2) still rank below the next kind of match.
const EXACT = 9;
const PATTERN = 6;
const UNDER = 3;

const queryText = (query: TutorialPlacement['query']): string =>
  (query ? Object.keys(query).sort().map((k) => `${k}=${query[k]}`).join('&') : '');

const placementKey = (tutorialId: string, p: TutorialPlacement): string =>
  `p:${tutorialId}#${p.phase ?? 0}@${p.path}${p.query ? `?${queryText(p.query)}` : ''}${p.hash ? `#${p.hash}` : ''}`;

/** The in-tree library's entries: every `surfaces` string, then every placement. */
export function entriesFromTutorials(tutorials: readonly TutorialData[]): HintEntry[] {
  const out: HintEntry[] = [];
  for (const tut of tutorials) {
    const stepTotal = tut.phases.reduce((n, ph) => n + ph.steps.length, 0);
    for (const surface of tut.surfaces ?? []) {
      // `?key=value` narrows a surface to a tab the page keeps in the URL (ADR 0490, 2026-12-26).
      const [path = '', search = ''] = surface.split('?');
      const query = search ? Object.fromEntries(new URLSearchParams(search)) : undefined;
      out.push({ tutorialId: tut.id, title: tut.title, path, ...(query ? { query } : {}), children: true, dismissKey: tut.id, legacy: true, stepTotal });
    }
    for (const p of tut.placements ?? []) {
      const phase = p.phase === undefined ? undefined : tut.phases.find((ph) => ph.number === p.phase);
      if (p.phase !== undefined && !phase) continue; // a phase the tutorial does not have: nothing to open
      out.push({
        ...p,
        tutorialId: tut.id,
        title: phase?.title ?? tut.title,
        dismissKey: placementKey(tut.id, p),
        legacy: false,
        stepIds: (phase ? [phase] : tut.phases).flatMap((ph) => ph.steps.map((s) => s.id)),
      });
    }
  }
  return out;
}

/** An adopter declaration's entries (`adopterTutorials.ts`). */
export function entriesFromDeclared(surfaces: readonly DeclaredSurface[]): HintEntry[] {
  return surfaces.map(({ key, ...s }) => ({ ...s, dismissKey: key ? `p:${key}` : placementKey(s.tutorialId, s), legacy: false }));
}

function queryMatches(query: TutorialPlacement['query'], search: string): boolean {
  if (!query) return true;
  const params = new URLSearchParams(search);
  return Object.entries(query).every(([k, v]) => params.get(k) === v);
}

/** The address's fragment, without the `#` and decoded; a malformed escape is compared as written. */
function fragment(hash: string): string {
  const raw = hash.replace(/^#/, '');
  try { return decodeURIComponent(raw); } catch { return raw; }
}

/**
 * A `surfaces` string's path (ADR 0488 D7, ADR 0490 2026-12-26): the page and the
 * pages under it, compared segment by segment, never as a raw string prefix (which
 * would make `/commerce` claim `/commerce-connect`). `*` stands for exactly one
 * segment (a campaign id in the Campaign Studio step routes). A full-length match is
 * exact, or a pattern when it used `*`; a shorter one is a page under it.
 */
function legacySpecificity(path: string, pathname: string, bonus: number): number {
  const want = path.split('/').filter(Boolean);
  const have = pathname.split('/').filter(Boolean);
  if (want.length === 0 || want.length > have.length) return 0;
  for (let i = 0; i < want.length; i++) if (want[i] !== '*' && want[i] !== have[i]) return 0;
  if (want.length < have.length) return UNDER + bonus;
  return (want.includes('*') ? PATTERN : EXACT) + bonus;
}

/** How specifically an entry matches an address, or 0 when it does not. */
function specificity(entry: HintEntry, pathname: string, search: string, hash: string): number {
  if (!queryMatches(entry.query, search)) return 0;
  if (entry.hash !== undefined && entry.hash !== fragment(hash)) return 0;
  const bonus = (entry.query ? 1 : 0) + (entry.hash !== undefined ? 1 : 0);
  if (entry.legacy) return legacySpecificity(entry.path, pathname, bonus);
  if (matchPath({ path: entry.path, end: true }, pathname)) return (/[:*]/.test(entry.path) ? PATTERN : EXACT) + bonus;
  if (entry.children && matchPath({ path: entry.path, end: false }, pathname)) return UNDER + bonus;
  return 0;
}

const fixedSegments = (path: string): number => path.split('/').filter((seg) => seg && !/^[:*]/.test(seg)).length;

/**
 * The entries that teach this address, most specific first, one per tutorial
 * phase (the same phase reached through two entries is offered once).
 */
export function matchEntries(entries: readonly HintEntry[], pathname: string, search = '', hash = ''): HintEntry[] {
  const scored = entries
    .map((entry, index) => ({ entry, index, score: specificity(entry, pathname, search, hash) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || fixedSegments(b.entry.path) - fixedSegments(a.entry.path) || a.index - b.index);
  const seen = new Set<string>();
  const out: HintEntry[] = [];
  for (const { entry } of scored) {
    const id = `${entry.tutorialId}#${entry.phase ?? ''}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(entry);
  }
  return out;
}

/** Has the learner finished what this entry teaches? `done` is their completed step ids for its tutorial. */
export function entryFinished(entry: HintEntry, done: readonly string[] | undefined): boolean {
  if (!done) return false;
  if (entry.stepIds) return entry.stepIds.length > 0 && entry.stepIds.every((id) => done.includes(id));
  return entry.stepTotal !== undefined && entry.stepTotal > 0 && done.length >= entry.stepTotal;
}

/** A tutorial's address under a reader path, at one phase when given (the reader's `phase-N` anchors). */
export function tutorialHref(readerPath: string, tutorialId: string, phase?: number): string {
  return `${readerPath}/${encodeURIComponent(tutorialId)}${phase === undefined ? '' : `#phase-${phase}`}`;
}

/** Is this address one of the tutorials' own pages (where a hint would be circular)? */
export function isTutorialsAddress(pathname: string, roots: readonly string[]): boolean {
  return roots.some((root) => pathname === root || pathname.startsWith(`${root}/`));
}
