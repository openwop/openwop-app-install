/**
 * The workspace/org selector every org-scoped page starts with — and the three
 * states its read actually has.
 *
 * THE IDIOM THIS REPLACES, copy-pasted across 17 pages:
 *
 *     const [orgs, setOrgs] = useState<Org[] | null>(null);
 *     const [orgId, setOrgId] = useState('');
 *     useEffect(() => {
 *       void listOrgs().then((o) => { setOrgs(o); setOrgId((c) => c || (o[0]?.orgId ?? '')); })
 *         .catch(() => setOrgs([]));   // <-- here
 *     }, []);
 *     useEffect(() => { if (orgId) load(orgId); }, [orgId]);
 *
 * `[]` collapses two different facts into one value: "this tenant has no
 * workspaces" and "we could not read them". The consequence is not cosmetic,
 * because `orgs` GATES A LATER FETCH: `orgId` stays `''`, the load effect never
 * fires, and the page's own rows state stays at its initial sentinel. So the
 * failure surfaces as a permanent skeleton, or as a "No workspaces — create one
 * to …" instruction, in a state that never failed at all. Hardening the rows read
 * (which several of these pages had done, carefully) cannot catch it: THE STATE
 * THAT FAILED IS NOT THE STATE THE PAGE RENDERS.
 *
 * So the read gets a third state and the caller is handed all three. Deliberately
 * state-only, NOT a rendered component: each page's failure copy names its own
 * subject ("the widget list", "the domain list") in its own i18n namespace, and a
 * shared card would either lose that or force a prop soup. Three lines per page
 * at the top of the render is the right amount of duplication.
 *
 * CORRECTION (2026-08-05, `HG-4`) — the paragraph above is OVERTURNED, and it
 * was overturned by the exact failure it predicted. "Three lines per page" was
 * written 18 times and diverged twice over: 9 of 18 pages ended up mixing
 * "workspace" and "organization" WITHIN ONE SCREEN (three used a third noun,
 * "stores"), and the three-state BRANCH ORDER — failed above empty above
 * loading — was independently got wrong on nine surfaces, each shipping a
 * skeleton with no terminal condition or a failed read dressed as an empty
 * account. A lint rule can check a noun; only a component can encode an order.
 *
 * `ui/OrgSelectionState` now renders these three states. The prediction here
 * was half right and worth preserving: losing the per-feature subject IS what
 * happened on the first attempt — centralising dropped twelve `orgsFailedBody`
 * clauses for one generic sentence, and a review caught it. The answer was not
 * to keep duplicating; it was to give the component `emptyBody`/`failedBody`
 * slots so the feature keeps its clause and the shared frame keeps the noun.
 *
 * The fetcher is injected because each feature has its own `listOrgs` — same
 * shape, different module. That also makes this trivially testable without a
 * network seam.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { setShellOrgId, useShellOrgId } from './shellOrg.js';

/** The shape every feature's `Org` shares; extra fields ride along untouched. */
export interface OrgLike { orgId: string; name?: string }

export interface OrgSelection<T extends OrgLike> {
  /** `null` while the first read is in flight. `[]` ONLY when the read succeeded
   *  and the tenant genuinely has none — never as a failure sentinel. */
  orgs: readonly T[] | null;
  /** `''` until an org is selected. Gate dependent loads on this, as before. */
  orgId: string;
  setOrgId: (id: string) => void;
  /** The read FAILED. Check this ABOVE any loading or empty branch, or the
   *  spinner/instruction wins and the distinction is decorative. */
  orgsFailed: boolean;
  /** Re-runs the read. Must be wired to the retry control: this hook's effect is
   *  the only place the read happens, so a retry that merely clears the error
   *  would restore the permanent skeleton it exists to remove. */
  retry: () => void;
}

/** Optional local lifecycle identity; auth remains with the calling feature.
 * Omitting this preserves the original three-argument display semantics. */
export interface OrgSelectionOptions { scopeKey: string | number }

/**
 * @param listOrgs    the feature's own org lister
 * @param enabled     pass a feature-toggle gate to defer the read (default true)
 * @param initialOrgId a pre-selected org — a `?org=` deep link or a seeded prop.
 *   Honoured if the read confirms it exists, so a shared link lands where it
 *   says. Without this the hook would silently redirect every deep link to the
 *   first org, which is a quieter version of the same lie this hook exists to
 *   stop: showing one thing while claiming another.
 *
 * ADR 1107 D1 — inside the app shell (`ui/shellOrg`, a module store), a page
 * with no `initialOrgId` PREFERS the shell's selected org, but only through a
 * confirmed read: the preference is applied in the same `.then` that already
 * validates `cur`, so an id the page's list does not contain falls back to the
 * first org, and a failed read leaves `orgId` `''` and `orgsFailed` true exactly
 * as before (the `OrgSelectionState` order is untouched). Choosing a LISTED org
 * with `setOrgId`, or a deep link the read confirms, records it in the shell so
 * the next page starts there. Outside the shell none of this runs.
 */
export function useOrgSelection<T extends OrgLike>(
  listOrgs: () => Promise<T[]>,
  enabled = true,
  initialOrgId = '',
  options?: OrgSelectionOptions,
): OrgSelection<T> {
  const [orgs, setOrgs] = useState<readonly T[] | null>(null);
  const [orgId, setOrgIdState] = useState(initialOrgId);
  // `''` outside the app shell, where the store is inert (ui/shellOrg).
  const shellOrgId = useShellOrgId();
  /** The page made its own choice: the shell stops steering this page. */
  const chosen = useRef(false);
  /** What a confirmed read should prefer when the page has no selection of its
   *  own. A ref, read inside `.then`, so the preference is the CURRENT one when
   *  the read lands rather than the one captured when it was issued. */
  const preferred = useRef(initialOrgId ? '' : shellOrgId);
  const orgsRef = useRef<readonly T[] | null>(null);
  // Refs are written after commit, never during render (the rule the scoped
  // owner below keeps too): an abandoned render must not change what a
  // still-committed read prefers.
  useEffect(() => {
    preferred.current = initialOrgId || chosen.current ? '' : shellOrgId;
    orgsRef.current = orgs;
  });
  const [orgsFailed, setOrgsFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const scoped = options !== undefined;
  const scopeKey = options?.scopeKey;
  // A committed A→B→A gets a distinct owner even when the scalar key repeats.
  // No request/subscription/ref mutation during render: abandoned renders cannot
  // invalidate the still-committed read. Effects and retry own request issuance.
  const owner = useMemo(() => ({ scopeKey, scoped, enabled }), [scopeKey, scoped, enabled]);
  const [acceptedOwner, setAcceptedOwner] = useState<typeof owner | null>(null);
  const requestSequence = useRef(0);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const sequence = ++requestSequence.current;
    const isCurrent = () => !cancelled && requestSequence.current === sequence;
    void listOrgs()
      .then((o) => {
        if (!isCurrent()) return;
        setOrgs(o);
        setOrgsFailed(false);
        setAcceptedOwner(owner);
        // Keep an existing selection if it is still present, else the shell's
        // selection if THIS list confirms it (ADR 1107 D1), else take the first.
        const pref = preferred.current;
        setOrgIdState((cur) => (cur && o.some((x) => x.orgId === cur)
          ? cur
          : pref && o.some((x) => x.orgId === pref) ? pref : (o[0]?.orgId ?? '')));
      })
      .catch(() => {
        if (!isCurrent()) return;
        // NOT `setOrgs([])`. `orgs` stays null (nothing is known) and the failure
        // gets its own flag, so the caller can tell "none" from "couldn't read".
        if (scoped) setOrgs(null);
        setOrgsFailed(true);
        setAcceptedOwner(owner);
      });
    return () => { cancelled = true; };
    // `listOrgs` is intentionally not a dep: callers pass a module-level function,
    // and depending on it would re-fetch on every render for any caller that
    // passes an inline arrow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, reload, owner, scoped]);

  // ADR 1107 D1 — the shell's selection can arrive AFTER this page's read
  // landed (the store looks up its workspace lazily). Until the page makes
  // its own choice, follow it, but only to an org this page's list contains.
  useEffect(() => {
    if (!shellOrgId || initialOrgId || chosen.current || !orgs) return;
    if (!orgs.some((x) => x.orgId === shellOrgId)) return;
    setOrgIdState(shellOrgId);
  }, [shellOrgId, initialOrgId, orgs]);

  // A deep link the read CONFIRMED seeds the shell, so the next page starts
  // where the link pointed (ADR 1107, "Pages that already take an org … seed the shell").
  useEffect(() => {
    if (!initialOrgId || orgId !== initialOrgId) return;
    if (orgs?.some((x) => x.orgId === initialOrgId)) setShellOrgId(initialOrgId);
  }, [initialOrgId, orgId, orgs]);

  /** The page's own choice. Recorded in the shell only when it is an org the
   *  page's current list contains, so the shell never learns an id the person
   *  was not shown. */
  const setOrgId = useCallback((id: string) => {
    chosen.current = true;
    setOrgIdState(id);
    if (id && orgsRef.current?.some((x) => x.orgId === id)) setShellOrgId(id);
  }, []);

  const retry = useCallback(() => {
    // Invalidate before React commits the retry effect, including an earlier
    // promise settling in the same event batch.
    ++requestSequence.current;
    if (scoped) setAcceptedOwner(null);
    setReload((n) => n + 1);
  }, [scoped]);
  if (!scoped) return { orgs, orgId, setOrgId, orgsFailed, retry };
  const accepted = enabled && acceptedOwner === owner;
  return {
    orgs: accepted ? orgs : null,
    orgId: accepted && !orgsFailed && orgs?.some((o) => o.orgId === orgId) ? orgId : '',
    setOrgId,
    orgsFailed: accepted && orgsFailed,
    retry,
  };
}
