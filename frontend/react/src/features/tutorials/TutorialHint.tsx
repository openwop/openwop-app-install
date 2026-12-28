/**
 * ADR 0488 D7 — contextual placement: "Teach me this".
 *
 * A tutorials INDEX is where tutorials go to be ignored. The completion evidence
 * is blunt about it — guidance works when it arrives inside the workflow the
 * learner is already in, and user-TRIGGERED guidance outperforms auto-triggered
 * by 2–4×. So a tutorial declares the routes it teaches (`surfaces`), and this
 * renders one quiet affordance on those screens.
 *
 * Three rules it will not break:
 *  - **Never auto-launches.** ADR 0488 D5 makes that an invariant, not a taste:
 *    ~70% of learners skip guidance that seizes the wheel. This offers; it never
 *    takes over. It links to the tutorial — it does not start a walkthrough.
 *  - **Dismissible, and it stays dismissed.** A hint the learner has waved off
 *    is noise on every subsequent visit, so dismissal persists per tutorial.
 *  - **Never on `/tutorials` itself**, where it would be circular.
 *
 * It is deliberately a low-emphasis inline affordance rather than a toast,
 * banner or modal: it must be ignorable at a glance by someone who knows the
 * screen, and findable by someone who does not.
 */
import { Button } from '../../ui/Button.js';
import { useTutorialHintClearance } from '../../ui/useTutorialHintClearance.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { TUTORIALS } from './registry.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { fetchTutorialProgress } from './tutorialsClient.js';

const DISMISS_KEY = 'openwop-app.tutorials.hintsDismissed';

function readDismissed(): string[] {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch { return []; }
}

/**
 * How closely a tutorial's surfaces match where the learner is; 0 for no match.
 *
 * A surface is a route, optionally narrowed:
 *  - `/funnels` matches that page and its children (`/funnels/abc`). Deliberately
 *    NOT a prefix match on raw strings: that would make `/commerce` claim
 *    `/commerce-connect`, a different feature entirely.
 *  - `*` stands for exactly one path segment. Put it where the campaign id goes in
 *    `/campaign-studio/campaigns/<id>/review` to name that step of any campaign.
 *  - `?key=value` narrows to a tab the page keeps in the URL:
 *    `/campaign-brief?tab=personas`. Every pair must be present.
 *
 * The score orders matches so the hint offers the tutorial for the page, step or
 * tab the learner is on, not the first one whose prefix happens to match: more
 * path segments beat fewer, a named segment beats `*`, and a matching `?key=value`
 * beats the same path without one.
 */
function surfaceScore(surface: string, pathname: string, search: string): number {
  const [path = '', query = ''] = surface.split('?');
  const want = path.split('/').filter(Boolean);
  const have = pathname.split('/').filter(Boolean);
  if (want.length === 0 || want.length > have.length) return 0;
  let score = 0;
  for (let i = 0; i < want.length; i++) {
    if (want[i] === '*') score += 9;
    else if (want[i] === have[i]) score += 10;
    else return 0;
  }
  if (query) {
    const params = new URLSearchParams(search);
    for (const [key, value] of new URLSearchParams(query)) {
      if (params.get(key) !== value) return 0;
      score += 5;
    }
  }
  return score;
}

function matchScore(surfaces: readonly string[] | undefined, pathname: string, search: string): number {
  let best = 0;
  for (const s of surfaces ?? []) best = Math.max(best, surfaceScore(s, pathname, search));
  return best;
}

export function TutorialHint(): JSX.Element | null {
  // Core-shrink Wave 1 (ADR 1241 P5, W1d) — no hint, and no progress read, once
  // the `tutorials` toggle resolves OFF. While access is loading the hint behaves
  // as before (the toggle defaults ON).
  const access = useFeatureAccess('tutorials');
  if (!access.loading && !access.enabled) return null;
  return <TutorialHintEnabled />;
}

function TutorialHintEnabled(): JSX.Element | null {
  const { t } = useTranslation('tutorials');
  const { pathname, search } = useLocation();
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  /**
   * ADR 0488 D7 — tutorials this learner has already FINISHED.
   *
   * Found by the whole-program grade pass: D7 shipped without consulting D4's
   * progress, so the hint kept offering "Teach me this" on a screen whose
   * tutorial the learner had already completed. Harmless once; nagging forever,
   * and it makes the affordance read as untargeted noise rather than help.
   *
   * Best-effort by design — a failed read simply leaves the hint offering, which
   * is the safe direction (an unhelpful offer beats hiding a tutorial someone
   * needs). Anonymous readers have no server progress and keep seeing it.
   */
  const [completed, setCompleted] = useState<Set<string>>(new Set());
  useEffect(() => {
    let cancelled = false;
    void fetchTutorialProgress().then((res) => {
      if (cancelled || !res.ok || !res.persisted) return;
      const done = new Set<string>();
      for (const row of res.rows) {
        const tut = TUTORIALS.find((t) => t.id === row.tutorialId);
        if (!tut) continue;
        const total = tut.phases.reduce((n, ph) => n + ph.steps.length, 0);
        if (total > 0 && row.completedStepIds.length >= total) done.add(row.tutorialId);
      }
      setCompleted(done);
    });
    return () => { cancelled = true; };
  }, []);

  const match = useMemo(() => {
    if (pathname === '/tutorials' || pathname.startsWith('/tutorials/')) return null;
    // The most specific match wins; registry order breaks a tie, so on a page
    // with several tutorials the next one is offered once one is done or dismissed.
    let best: (typeof TUTORIALS)[number] | null = null;
    let bestScore = 0;
    for (const tut of TUTORIALS) {
      if (dismissed.includes(tut.id) || completed.has(tut.id)) continue;
      const score = matchScore(tut.surfaces, pathname, search);
      if (score > bestScore) { best = tut; bestScore = score; }
    }
    return best;
  }, [pathname, search, dismissed, completed]);

  const hintRef = useRef<HTMLElement>(null);
  useTutorialHintClearance(hintRef, match !== null);

  if (!match) return null;

  const dismiss = (): void => {
    const next = [...dismissed, match.id];
    setDismissed(next);
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  };

  return (
    <aside ref={hintRef} className="tutorial-hint" role="complementary" aria-label={t('hintRegionLabel')}>
      <span className="tutorial-hint__text">{t('hintLede', { title: match.title })}</span>
      <Link className="btn-link" to={`/tutorials/${encodeURIComponent(match.id)}`}>{t('hintCta')}</Link>
      <Button variant="quiet" size="sm" onClick={dismiss}>{t('hintDismiss')}</Button>
    </aside>
  );
}
