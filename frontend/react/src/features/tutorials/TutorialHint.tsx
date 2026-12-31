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
 *
 * ADR 1378 D2 — placement beyond a route prefix. A place can also be a route
 * pattern with params, a tab (a query match), a section a page opens by its
 * fragment (`hash`) and one PHASE of a tutorial, and a page can have more than one: the most specific match is offered, the rest
 * sit behind a closed "More for this page". `placement.ts` holds the matching.
 * With an adopter's declaration (`adopterTutorials.ts`) the places come from it
 * alone, and the hint links into the adopter's reader; the adopter's tutorial
 * text is never loaded here.
 */
import { Button } from '../../ui/Button.js';
import { useTutorialHintClearance } from '../../ui/useTutorialHintClearance.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { TUTORIALS } from './registry.js';
import { ADOPTER_TUTORIALS_CONFIG, tutorialPaths } from './adopterTutorials.js';
import { entriesFromDeclared, entriesFromTutorials, entryFinished, isTutorialsAddress, matchEntries, tutorialHref, type HintEntry } from './placement.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { fetchTutorialProgress } from './tutorialsClient.js';

const DISMISS_KEY = 'openwop-app.tutorials.hintsDismissed';
/** The most entries listed under "More for this page"; the hint stays one small corner card. */
const MORE_MAX = 4;

function readDismissed(): string[] {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch { return []; }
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
  const { pathname, search, hash } = useLocation();
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  /**
   * ADR 0488 D7 — what this learner has already FINISHED, by tutorial.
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
  const [done, setDone] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  useEffect(() => {
    let cancelled = false;
    void fetchTutorialProgress().then((res) => {
      if (cancelled || !res.ok || !res.persisted) return;
      setDone(new Map(res.rows.map((row) => [row.tutorialId, row.completedStepIds])));
    });
    return () => { cancelled = true; };
  }, []);

  const config = ADOPTER_TUTORIALS_CONFIG;
  const offer = useMemo((): { primary: HintEntry; more: HintEntry[]; reader: string } | null => {
    const paths = tutorialPaths(config);
    if (isTutorialsAddress(pathname, paths.own)) return null;
    // Built per look-up, not once: the stock registry is a plain array.
    const entries = config ? entriesFromDeclared(config.surfaces ?? []) : entriesFromTutorials(TUTORIALS);
    const open = matchEntries(entries, pathname, search, hash)
      .filter((e) => !dismissed.includes(e.dismissKey) && !entryFinished(e, done.get(e.tutorialId)));
    const primary = open[0];
    if (!primary) return null;
    // A `surfaces` string is never listed as "more": two stock tutorials on one
    // route keep the D7 behaviour (the next is offered once the first is dismissed).
    return { primary, more: open.slice(1).filter((e) => !e.legacy).slice(0, MORE_MAX), reader: paths.reader };
  }, [config, pathname, search, hash, dismissed, done]);

  const hintRef = useRef<HTMLElement>(null);
  useTutorialHintClearance(hintRef, offer !== null);

  if (!offer) return null;
  const { primary, more, reader } = offer;

  /** Dismisses what is shown: the primary and anything listed under "more", each by its own key. */
  const dismiss = (): void => {
    const next = [...new Set([...dismissed, primary.dismissKey, ...more.map((e) => e.dismissKey)])];
    setDismissed(next);
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  };

  return (
    <aside ref={hintRef} className={more.length > 0 ? 'tutorial-hint tutorial-hint--more' : 'tutorial-hint'} role="complementary" aria-label={t('hintRegionLabel')}>
      <span className="tutorial-hint__text">{t('hintLede', { title: primary.title })}</span>
      <Link className="btn-link" to={tutorialHref(reader, primary.tutorialId, primary.phase)}>{t('hintCta')}</Link>
      <Button variant="quiet" size="sm" onClick={dismiss}>{t('hintDismiss')}</Button>
      {more.length > 0 ? (
        // Closed until asked: the hint never opens anything by itself.
        <details className="tutorial-hint__more">
          <summary>{t('hintMore')}</summary>
          <ul className="tutorial-hint__more-list">
            {more.map((e) => (
              <li key={e.dismissKey}>
                <Link className="btn-link" to={tutorialHref(reader, e.tutorialId, e.phase)}>{e.title}</Link>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </aside>
  );
}
