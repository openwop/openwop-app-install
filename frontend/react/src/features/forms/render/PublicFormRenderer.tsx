/**
 * ADR 0331 §D1 — the ONE public form fill renderer. Fetches the published
 * render schema from the existing public JSON API, renders the fields as
 * `ui/Field` controls, validates through the shared ADR 0197 engine
 * (`deriveFields.ts`), and submits back to the same API — so every host
 * surface (CMS `form` section, the `/f/:formId` hosted page, funnel-bound
 * pages) shares one fill experience and the server's abuse controls.
 *
 * Public-surface posture: no authed clients, no feature-access hooks —
 * published-only + toggle-on is enforced server-side, and ANY failure to
 * resolve the form renders `renderUnavailable` (default: nothing), never a
 * draft-existence leak. The honeypot rides as a visually-hidden input the
 * server named in the render schema; bots fill it, people never see it.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { config, fetchOpts } from '../../../client/config.js';
import { Notice } from '../../../ui/Notice.js';
import { Skeleton } from '../../../ui/Skeleton.js';
import { CheckIcon } from '../../../ui/icons/index.js';
import { CheckboxField, SelectField, TextField, TextareaField } from '../../../ui/Field.js';
import type { FieldError } from '../../../runs/inputSchemaForm.js';
import { consentVersionsOf, formSteps, hiddenValuesFrom, validatePublicField, validatePublicValues, visibleFields, type PublicFormField } from './deriveFields.js';
import { useFormEmbed } from './embedContext.js';
import { utmParams, visitSource, visitorSignal } from '../../site/visitorSignal.js';
import { adClickFor, syncAdClick } from '../../site/adClick.js';
import { advertisingAllowedFor, consentTokenFor } from '../../site/visitorConsent.js';

/** The visitor's answers: text, a ticked box, or the ticked options of a multiple-choice
 *  question (ADR 1323 D1). Hidden fields are not here: they are read from the link at submit. */
type Answers = Record<string, string | boolean | string[]>;

interface RenderSchema {
  formId: string;
  title: string;
  fields: PublicFormField[];
  honeypotField: string;
  /** FRM-06 — the server's signed hand-out time, sent back untouched on submit. */
  timingToken?: string;
  submitMessage?: string;
}

export interface PublicFormRendererProps {
  formId: string;
  /** ADR 0332 — opaque embed context persisted onto the submission's meta. */
  context?: Record<string, string>;
  onSubmitted?: (submissionId: string) => void;
  /** Rendered when the form is missing/unpublished/toggled off (uniform 404).
   *  FORM-UX-4: an OVERRIDE now, not the only thing standing between a visitor
   *  and blank space — see the default below. */
  renderUnavailable?: () => React.ReactNode;
  /** Hide the form title (the embedding surface already shows its own). */
  hideTitle?: boolean;
  /** Heading level for the form title — the hosted page passes 'h1' so the
   *  public document has a proper heading root (FRMX-7). */
  titleAs?: 'h1' | 'h2';
  /** ADR 1064 — the CMS form card: short one-line fields (text, email,
   *  number) pair two to a row on wide screens, and the success state leads
   *  with a tick. Off by default, so every other embed is unchanged. */
  card?: boolean;
  /** ADR 1080 D12 — the embedding section's own words for the button. */
  submitLabel?: string | undefined;
}

const ROOT = () => `${config.baseUrl}/host/openwop-app/public-forms`;

/** FORM-UX-3 — the draft-key namespace. Every key this component writes starts
 *  with it, so the legacy sweep below can find (and drop) the unscoped ones. */
const DRAFT_PREFIX = 'owp-form-draft:';
/** FORM-UX-3 — how long an unsent draft may sit on a device. Long enough to
 *  survive a genuine interruption (a phone call, a tab switch, a reload), short
 *  enough that a shared machine is not carrying a stranger's answers into the
 *  afternoon. Paired with the visit key, not a substitute for it. */
const DRAFT_TTL_MS = 30 * 60 * 1000;

/**
 * FORM-UX-3 — the per-VISIT id. `sessionStorage` is scoped to one tab and dies
 * with it, so this is the closest thing a public page has to "the same person,
 * still here". Falls back to an in-memory id when storage is unavailable
 * (private mode, sandboxed iframe) — which simply means no resume, the safe
 * direction: a resume that cannot be scoped must not happen.
 */
/** ADR 1323 D1 — a question answered by ticking options: a fieldset named by its legend,
 *  with the shared help and error wiring of `ui/Field`, so it reads as the other fields do. */
function ChoiceGroup({ name, label, required, help, error, sensitivity, children }: {
  name: string; label: string; required: boolean; help?: string; error?: string; sensitivity?: string;
  children: (described: { 'aria-describedby'?: string; 'aria-invalid'?: true }) => React.ReactNode;
}): JSX.Element {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <fieldset className="field" data-field={name} {...(sensitivity ? { 'data-owx-sensitivity': sensitivity } : {})}
      {...(required ? { 'aria-required': true } : {})} {...(error ? { 'aria-invalid': true } : {})}>
      <legend className="field-label">
        {label}
        {required ? <span className="field-required" aria-hidden="true">*</span> : null}
      </legend>
      <div className="u-grid u-gap-1">{children({ ...(describedBy ? { 'aria-describedby': describedBy } : {}), ...(error ? { 'aria-invalid': true as const } : {}) })}</div>
      {help ? <div className="field-help" id={helpId}>{help}</div> : null}
      {error ? <div className="field-error" id={errorId} role="alert">{error}</div> : null}
    </fieldset>
  );
}

let memoryVisitKey: string | null = null;
function visitKey(): string {
  const mint = (): string => `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const existing = sessionStorage.getItem('owp-form-visit');
    if (existing) return existing;
    const next = mint();
    sessionStorage.setItem('owp-form-visit', next);
    return next;
  } catch {
    memoryVisitKey = memoryVisitKey ?? mint();
    return memoryVisitKey;
  }
}

/**
 * FORM-UX-3 — drop every draft that is not THIS VISIT's, plus anything past the
 * TTL. Runs on mount, so a device that already carries a previous visitor's
 * unscoped draft is cleaned the first time any form renders on it — the
 * migration half, without which this fix would not reach the devices that
 * actually have the problem.
 *
 * ADR 0584 §Correction (FORM-DRAFT-1) — THIS VISIT'S, not THIS FORM'S. The
 * first cut spared only the exact `currentKey`, so every OTHER form's draft
 * from the same live visit was deleted on mount. A funnel with a form on step 1
 * and a different form on step 2: the visitor part-fills step 1, clicks
 * Continue, step 2 mounts under a new `formId`, this effect re-runs and wipes
 * step 1 — so the in-page Back showed an empty form that had resumed correctly
 * BEFORE the fix. Same on a CMS page rendering two forms, or on either one
 * re-mounting through the new Retry. The visit id, not the form id, is what
 * scoping is about; sparing one key made the migration a data-loss bug.
 */
function pruneStaleDrafts(visit: string): void {
  try {
    const now = Date.now();
    const doomed: string[] = [];
    const mine: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(DRAFT_PREFIX)) continue;
      // A form id may itself contain ':' (`form:<uuid>`), so the visit is the
      // SUFFIX, never a positional segment.
      (k.endsWith(`:${visit}`) ? mine : doomed).push(k);
    }
    // Another visit's (or a legacy unscoped) key goes unconditionally; every one
    // of THIS visit's is judged on age.
    for (const k of doomed) localStorage.removeItem(k);
    for (const k of mine) {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { savedAt?: number };
        if (typeof parsed?.savedAt !== 'number' || now - parsed.savedAt > DRAFT_TTL_MS) localStorage.removeItem(k);
      } catch { localStorage.removeItem(k); /* a non-JSON legacy blob cannot be aged — drop it */ }
    }
  } catch { /* private mode / quota — best-effort by design */ }
}

/** GC-FRM-6 (grade pass 2026-07-10) — in-flight fetch dedupe: a CMS page can
 *  render the SAME form in several sections; concurrent mounts share ONE
 *  request. Deliberately NOT a TTL cache (definitions change — only the
 *  in-flight promise is shared; it clears on settle). */
const inFlightForms = new Map<string, Promise<RenderSchema>>();
function fetchPublicForm(formId: string): Promise<RenderSchema> {
  const existing = inFlightForms.get(formId);
  if (existing) return existing;
  const p = fetch(`${ROOT()}/${encodeURIComponent(formId)}`, fetchOpts({}))
    .then(async (r) => {
      if (!r.ok) throw Object.assign(new Error(String(r.status)), { status: r.status });
      return (await r.json()) as RenderSchema;
    })
    .finally(() => { inFlightForms.delete(formId); });
  inFlightForms.set(formId, p);
  return p;
}

/** FRM-03 — the only link a submit reply may put on the page: a full https address. */
function endingLinkOk(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try { const u = new URL(raw); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; }
}

export function PublicFormRenderer({ formId, context, onSubmitted, renderUnavailable, hideTitle, titleAs, card = false, submitLabel }: PublicFormRendererProps): JSX.Element | null {
  const { t } = useTranslation('forms');
  // ADR 0339 §D2 — an embedding surface (funnel viewer) can supply context +
  // an onSubmitted hook via the provider; explicit props win on key conflicts.
  const embed = useFormEmbed();
  // R2 F2 — 'unavailable' means the SERVER answered 404 (missing/unpublished,
  // the uniform-404 posture); 'loadFailed' means the READ failed (5xx/network)
  // — a different fact that must never claim "the link is out of date".
  const [schema, setSchema] = useState<RenderSchema | null | 'unavailable' | 'loadFailed'>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [values, setValues] = useState<Answers>({});
  const [honeypot, setHoneypot] = useState('');
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [state, setState] = useState<'idle' | 'submitting' | 'done' | 'failed'>('idle');
  const [submitFailure, setSubmitFailure] = useState<'transient' | 'capacity' | 'rejected' | 'tooLarge'>('transient');
  // FRM-03 — the ending the server chose for this visitor's answers. The form's
  // other endings are never sent to the browser.
  const [ending, setEnding] = useState<{ message?: string; linkUrl?: string }>({});
  // FRMB-IDEM — one at-most-once key per fill session: a network retry or
  // double-click replays the same submission server-side (no duplicate lead).
  // Guarded: this is a PUBLIC surface that can render inside http:// embeds,
  // where non-secure contexts lack crypto.randomUUID (unlike the auth-walled
  // app, which is always https). Fallback stays unique-enough for dedupe.
  const mintClientKey = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `fk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const [clientKey, setClientKey] = useState(mintClientKey);
  const successRef = useRef<HTMLDivElement | null>(null);
  // F-G2 — "validate late, revalidate early": a field is only judged once the
  // visitor has LEFT it (blur), and thereafter re-judged as they type, so we
  // never shout at someone mid-word but do clear the error the moment it's fixed.
  const [touched, setTouched] = useState<Record<string, true>>({});
  const summaryId = useId();
  // F-G3 — the summary needs to move focus to a control, and `ui/Field` mints
  // its own ids, so hold the elements directly. (A `[name="…"]` selector was
  // the first cut and was WRONG: it needs `CSS.escape`, which is absent in
  // jsdom and in older embedded webviews — exactly where a public form runs.)
  const controlRefs = useRef<Record<string, HTMLElement | null>>({});
  // ADR 0558 — the step the visitor is on, as an index into the VISIBLE steps
  // (`formSteps`). Earlier steps never move when an answer changes (a condition
  // only names an EARLIER field), so an index is stable; it is clamped anyway.
  // Mirrored in a ref so the draft written from a change handler carries it.
  const [stepIx, setStepIxState] = useState(0);
  const stepRef = useRef(0);
  const setStepIx = (n: number): void => { stepRef.current = n; setStepIxState(n); };
  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);

  // R2 F-G5 — save-and-resume, the Tally model: unsent answers persist in THIS
  // BROWSER only (localStorage; they never leave the device, so no server-side
  // partial-capture privacy decision is needed). Restored on return with a
  // visible notice + a start-over control; cleared on successful submit.
  //
  // FORM-UX-3 (ADR 0584) — WHAT THIS GOT WRONG, and why it was a Blocker. The
  // key was `owp-form-draft:<formId>` — the FORM id alone. No TTL, no expiry, no
  // visitor scoping, and cleared only on a SUCCESSFUL submit or an explicit
  // "Start over". So on any shared device — a public terminal, a lent tablet, the
  // "kiosk/table-top" use the "Submit another response" button below was
  // explicitly built for — an abandoned half-filled form was restored to the
  // NEXT PERSON, under copy asserting it was theirs: "We restored *your*
  // in-progress answers". A stranger's name, email and free text.
  //
  // Two changes close it, and both are needed:
  //   1. VISIT SCOPING. The key carries a per-visit id held in `sessionStorage`,
  //      which the browser scopes to ONE TAB and discards when that tab closes.
  //      A different person on the same device is, by construction, a different
  //      visit — so the bleed cannot happen rather than being unlikely to.
  //   2. A TTL. A visit that stays open for hours (a kiosk tab nobody closes) is
  //      the case scoping alone does not cover, so a draft older than
  //      `DRAFT_TTL_MS` is dropped rather than restored.
  // Plus a MIGRATION: legacy unscoped keys already on real devices are PURGED on
  // mount, never read. Leaving them readable would have made this fix cosmetic
  // for exactly the devices that already carry someone else's answers.
  const [resumed, setResumed] = useState(false);
  const visit = visitKey();
  const draftKey = `${DRAFT_PREFIX}${formId}:${visit}`;
  useEffect(() => {
    let active = true;
    setSchema(null); setValues({}); setErrors([]); setTouched({}); setState('idle'); setResumed(false); setStepIx(0);
    // FORM-UX-3 — BEFORE any read: drop other VISITS' drafts (incl. the legacy
    // unscoped keys) and anything past the TTL. Scoped by visit, never by form
    // — see `pruneStaleDrafts` (FORM-DRAFT-1).
    pruneStaleDrafts(visit);
    void fetchPublicForm(formId)
      // A schema whose `fields` isn't an array renders the unavailable state
      // rather than crashing every `schema.fields.map` below (pricing-'*' class).
      .then((s) => {
        if (!active) return;
        if (!Array.isArray(s?.fields)) { setSchema('unavailable'); return; }
        setSchema(s);
        try {
          const raw = localStorage.getItem(draftKey);
          if (raw) {
            // FORM-UX-3 — a TIMESTAMPED envelope. A blob with no `savedAt` is a
            // pre-ADR-0584 draft (or a tampered one) and is refused, not read:
            // the whole point is that an un-ageable draft is exactly the one
            // that outlives its visitor.
            const env = JSON.parse(raw) as { savedAt?: number; values?: Record<string, unknown>; step?: unknown };
            if (typeof env?.savedAt !== 'number' || Date.now() - env.savedAt > DRAFT_TTL_MS || !env.values) {
              localStorage.removeItem(draftKey);
              return;
            }
            const draft = env.values;
            // R2R R3 — restore only TYPE-compatible values: a field whose type
            // changed since the draft was saved (string into a now-checkbox, or
            // vice versa) would pass client validation and then 400 server-side
            // with nothing visibly wrong — or worse, record a consent the UI
            // never showed as checked.
            const typeOf = new Map(s.fields.map((f) => [f.key, f.type]));
            const entries = Object.entries(draft).filter(([k, v]) => {
              const ft = typeOf.get(k);
              if (!ft || ft === 'hidden') return false;
              // ADR 1323 D2 — a consent box is never ticked for the visitor, not even from
              // their own earlier visit: the words may have changed since.
              if (s.fields.some((f) => f.key === k && f.consent)) return false;
              // ADR 1323 D1 — a multiple-choice draft is a list of strings.
              if (ft === 'multiselect') return Array.isArray(v) && v.every((x) => typeof x === 'string');
              return ft === 'checkbox' ? typeof v === 'boolean' : typeof v === 'string';
            });
            if (entries.length > 0) {
              setValues(Object.fromEntries(entries) as Answers); setResumed(true);
              // ADR 0558 — resume on the step the visitor left (clamped at render).
              if (typeof env.step === 'number' && Number.isInteger(env.step) && env.step > 0) setStepIx(env.step);
            }
          }
        } catch { /* private mode / quota — resume is best-effort by design */ }
      })
      .catch((err: unknown) => {
        if (!active) return;
        const status = (err as { status?: number }).status;
        setSchema(status === 404 || status === 410 ? 'unavailable' : 'loadFailed');
      });
    return () => { active = false; };
  }, [formId, draftKey, visit, loadAttempt]);

  if (schema === 'unavailable') {
    // FORM-UX-4 (ADR 0584) — this used to be `renderUnavailable?.() ?? null`,
    // i.e. RENDER NOTHING unless the embedder remembered to pass a state. Only
    // the hosted `/f/:formId` page ever did. So a deleted, unpublished or
    // toggled-off form VANISHED from a public marketing page while its own
    // eyebrow and heading stayed on screen — the visitor read "Get in touch"
    // over blank space — and on a funnel step, where advance only fires on
    // submit, it became a DEAD END WITH NO EXIT. The default is now a designed
    // state; `renderUnavailable` remains the per-surface override, and an
    // embedding surface can supply one through the provider (the funnel does,
    // and its version carries the way forward).
    const supplied = renderUnavailable ?? embed?.renderUnavailable;
    if (supplied) return <>{supplied()}</>;
    return (
      <div className="u-grid u-gap-2 u-justify-start">
        <Notice variant="info">{t('fillUnavailable')}</Notice>
      </div>
    );
  }
  if (schema === 'loadFailed') {
    // Rendered on EVERY surface incl. embeds — a funnel step that silently
    // showed nothing on a network blip dead-ended the visitor (R2 F2).
    return (
      <div role="alert" className="u-grid u-gap-2 u-justify-start">
        <p className="u-m-0">{t('fillLoadFailed')}</p>
        <button type="button" className="fp-btn fp-btn--ghost" onClick={() => setLoadAttempt((n) => n + 1)}>{t('common:retry')}</button>
      </div>
    );
  }
  // RUX-1 (grade pass 2026-07-10) — a designed loading state (the full-page
  // canon), not a bare muted line; role=status so SR users hear the wait.
  if (schema === null) return <div className="u-p-2" role="status" aria-label={t('common:loading', { defaultValue: 'Loading…' })}><Skeleton /></div>;

  // ADR 0808 — the fields the visitor can see right now. Everything below —
  // validation, the summary, the submit payload and the render — reads this,
  // never `schema.fields`, so a hidden field is never judged, sent or drawn.
  // ADR 0558 — nor is a field of a step the answers skip, nor a page break.
  const shown = visibleFields(schema.fields, values);
  // ADR 0558 — the visible steps; a form with no page break is one step, and
  // renders exactly as before (no progress, no Back, no Next).
  const steps = formSteps(schema.fields, values);
  const multiStep = steps.length > 1;
  const at = Math.min(stepIx, Math.max(0, steps.length - 1));
  const isLastStep = at >= steps.length - 1;
  const stepFields = steps[at]?.fields ?? [];
  const stepLabel = steps[at]?.brk?.label ?? '';
  const saveDraft = (nextValues: Answers, step: number): void => {
    try { localStorage.setItem(draftKey, JSON.stringify({ savedAt: Date.now(), values: nextValues, step })); } catch { /* best-effort */ }
  };
  /** ADR 0558 — move to a step: its errors start clean, the draft remembers it,
   *  and focus lands on the step heading so a screen reader announces "Step N
   *  of M: <name>" (the progress is inside the heading's name). */
  const goToStep = (n: number): void => {
    setStepIx(n);
    setErrors([]);
    saveDraft(values, n);
    requestAnimationFrame(() => stepHeadingRef.current?.focus());
  };

  const errFor = (key: string): string | undefined => {
    const e = errors.find((x) => x.name === key);
    if (!e) return undefined;
    // ADR 1323 D1 — the author's own words for this field, when they wrote some.
    // Never in place of "the consent words changed" (ADR 1323 D2), which is not a failed check.
    const own = e.key === 'errConsentChanged' ? undefined : schema.fields.find((f) => f.key === key)?.errorMessage;
    return own || t(`runs:${e.key}`, e.values ?? {});
  };

  /** Re-judge ONE field through the same engine submit uses, and splice its
   *  result into the error list (never touching the other fields' errors). */
  const revalidate = (key: string, nextValues: Answers): void => {
    const found = validatePublicField(visibleFields(schema.fields, nextValues), key, nextValues);
    setErrors((prev) => [...prev.filter((e) => e.name !== key), ...(found ? [found] : [])]);
  };

  /** Change handler: record the value, and re-judge only a field the visitor
   *  has already left (so typing into a fresh field stays quiet). */
  const onValue = (key: string, v: string | boolean | string[]): void => {
    setValues((prevValues) => {
      const nextValues = { ...prevValues, [key]: v };
      if (touched[key]) revalidate(key, nextValues);
      // FORM-UX-3 — stamped, so the draft can be AGED. An unstamped bag cannot
      // expire, and a draft that cannot expire is the shared-device defect.
      saveDraft(nextValues, stepRef.current);
      return nextValues;
    });
  };

  /** Blur handler: the field has been left, so it's now fair to judge it. */
  const onBlurField = (key: string): void => {
    setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    revalidate(key, values);
  };

  /** F-G3 — the error summary's ordered problem list, in FIELD order (not the
   *  order the engine happened to emit), each linking to its control. */
  const summary = stepFields
    .filter((f) => errors.some((e) => e.name === f.key))
    .map((f) => ({ key: f.key, label: f.label, message: errFor(f.key) ?? '' }));

  const submit = async (ev: React.FormEvent): Promise<void> => {
    ev.preventDefault();
    // Held now: React clears `currentTarget` once the handler awaits.
    const formNode = ev.currentTarget as HTMLFormElement;
    // ADR 0558 — before the last step the button is Next: judge THIS step's
    // fields only (the same engine submit uses, filtered), and move on when they
    // pass. Enter in a field submits the form, so it advances the same way.
    if (!isLastStep) {
      const stepErrors = validatePublicValues(stepFields, values);
      setErrors(stepErrors);
      setTouched((prev) => ({ ...prev, ...Object.fromEntries(stepFields.map((f) => [f.key, true as const])) }));
      if (stepErrors.length > 0) {
        const formEl = ev.currentTarget as HTMLFormElement;
        requestAnimationFrame(() => { formEl.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); });
        return;
      }
      goToStep(at + 1);
      return;
    }
    const found = validatePublicValues(shown, values);
    setErrors(found);
    // Everything has now been judged, so every field is "touched" — typing a
    // fix clears its error immediately instead of waiting for another submit.
    setTouched(Object.fromEntries(shown.map((f) => [f.key, true as const])));
    // ADR 0558 — a problem on an earlier step (a resumed draft can carry one)
    // takes the visitor back to the first step that holds it.
    const firstBad = found.length > 0 ? steps.findIndex((st) => st.fields.some((f) => found.some((e) => e.name === f.key))) : -1;
    if (firstBad >= 0 && firstBad !== at) setStepIx(firstBad);
    if (found.length > 0) {
      // RUX-1 — move focus to the first invalid control so keyboard/SR users
      // land on the problem, not on the submit button. ui/Field stamps
      // aria-invalid on the control once the error state commits; rAF fires
      // after that commit.
      const formEl = ev.currentTarget as HTMLFormElement;
      requestAnimationFrame(() => {
        formEl.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      });
      return;
    }
    setState('submitting');
    try {
      // ADR 1323 D1 — a hidden field's value is read from this page's address now, never
      // from a draft; the server applies the fixed value when there is none.
      const linked = hiddenValuesFrom(shown, typeof window !== 'undefined' ? window.location.search : '');
      const kept = { ...Object.fromEntries(shown.filter((f) => f.key in values).map((f) => [f.key, values[f.key]])), ...linked };
      const body: Record<string, unknown> = { values: { ...kept, [schema.honeypotField]: honeypot }, clientKey };
      // ADR 1323 D2 — the version of each consent text this form showed.
      const shownConsent = consentVersionsOf(shown);
      if (Object.keys(shownConsent).length > 0) body.consentVersions = shownConsent;
      // FRM-06 — how long the form was open is the second spam signal. Nothing
      // is asked of the visitor and nothing is rendered for it.
      if (schema.timingToken) body.timing = schema.timingToken;
      const mergedContext = { ...(embed?.context ?? {}), ...(context ?? {}) };
      if (Object.keys(mergedContext).length > 0) body.context = mergedContext;
      if (embed?.consentToken) body.consentToken = embed.consentToken; // ADR 0860 D3
      // R2 F5 — the submit API has accepted referrer + UTM attribution since
      // ADR 0226 and no first-party surface ever sent them: the marketing
      // attribution this feature exists to capture was dark end-to-end. Page
      // metadata only (where the visitor came from) — never form content;
      // the server bounds both.
      //
      // On a page that names its site, the visit itself is known: the tags and
      // referrer it ARRIVED with, and, only while this visitor allows analytics, the
      // visitor key that lets the submission count as their conversion. The server
      // decides consent again. The standalone `/f/:formId` page names no site.
      if (embed?.orgId) {
        const signal = visitorSignal(embed.orgId);
        if (signal) {
          body.sessionKey = signal.visitorKey;
          if (signal.consentToken) body.consentToken = signal.consentToken;
        }
        // ADR 1289 D9 — under an advertising yes, the consent token and the ad click the
        // visit arrived with, so the lead can be matched to the ad. The server checks the
        // advertising choice again.
        if (advertisingAllowedFor(embed.orgId)) {
          const token = consentTokenFor(embed.orgId);
          if (token && !body.consentToken) body.consentToken = token;
          syncAdClick(embed.orgId); // the form's own address may be the landing page
          const click = adClickFor(embed.orgId);
          if (click) body.adClick = click;
        }
        const from = visitSource(embed.orgId);
        if (from.referrer) body.referrer = from.referrer;
        if (from.utm) body.utm = utmParams(from.utm);
      } else if (typeof window !== 'undefined') {
        if (document.referrer) body.referrer = document.referrer;
        const utm: Record<string, string> = {};
        for (const [k, v] of new URLSearchParams(window.location.search)) {
          if (k.startsWith('utm_') && v) utm[k] = v;
        }
        if (Object.keys(utm).length > 0) body.utm = utm;
      }
      const r = await fetch(`${ROOT()}/${encodeURIComponent(formId)}/submit`, fetchOpts({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }));
      if (r.status === 409) {
        // ADR 1323 D2 — the consent words changed while the visitor read the old ones. Show
        // the new words with those boxes unticked, say so at each, and store nothing.
        const refusal = (await r.json().catch(() => ({}))) as { details?: { reason?: unknown; fields?: unknown } };
        const changed = refusal.details?.reason === 'consent_text_changed' && Array.isArray(refusal.details.fields)
          ? refusal.details.fields.filter((k): k is string => typeof k === 'string') : null;
        if (changed && changed.length > 0) {
          const fresh = await fetchPublicForm(formId);
          setSchema(fresh);
          setValues((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => !changed.includes(k))));
          setErrors(changed.map((name) => ({ name, key: 'errConsentChanged' as const })));
          setState('idle');
          requestAnimationFrame(() => { formNode.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(); });
          return;
        }
      }
      if (!r.ok) throw Object.assign(new Error(String(r.status)), { status: r.status });
      const res = (await r.json()) as { submissionId?: string; message?: unknown; linkUrl?: unknown; redirect?: unknown };
      // FORM-UX-1 (ADR 0584) — THE INVARIANT: a submission id is the only proof
      // the server stored anything, so nothing downstream of "we received this"
      // may happen without one. A 2xx carrying no id gets the REJECTED failure
      // state, not a thank-you.
      //
      // What this replaces (R2 F8): "Both callbacks now fire on any 2xx", chosen
      // because gating on the id left a funnel showing "Thanks" while never
      // advancing — "an observable inconsistency that leaked more than advancing
      // does". The reasoning was sound and the premise was wrong: the fix for
      // "thanks without an advance" is not "advance without a submission", it is
      // to stop saying thanks. The server no longer produces an id-less 2xx at
      // all (a tripped abuse control now quarantines and returns a real id), so
      // this branch should be unreachable in practice — which is exactly why it
      // must be honest rather than optimistic: a client that trusts an id-less
      // 2xx re-opens the whole defect the moment any surface produces one.
      const submissionId = typeof res.submissionId === 'string' ? res.submissionId : '';
      if (!submissionId) {
        setSubmitFailure('rejected');
        setState('failed');
        return;
      }
      setEnding({ ...(typeof res.message === 'string' && res.message ? { message: res.message } : {}), ...(endingLinkOk(res.linkUrl) ? { linkUrl: res.linkUrl } : {}) });
      setState('done');
      try { localStorage.removeItem(draftKey); } catch { /* best-effort */ }
      onSubmitted?.(submissionId); embed?.onSubmitted?.(submissionId);
      // FRM-03 — the server says `redirect` only for a live domain of the form's own
      // client. Inside an embed the host page owns navigation, so the link stays.
      if (res.redirect === true && !embed && typeof res.linkUrl === 'string' && res.linkUrl && endingLinkOk(res.linkUrl)) window.location.assign(res.linkUrl);
    } catch (err) {
      // R2 F3 — differentiate what retrying can and cannot fix: 429 = the form
      // is not taking submissions (retrying now is futile); 413/400 = the
      // server rejected the CONTENT (retrying unchanged answers is futile);
      // everything else = transient, retry is honest. Typed answers are
      // preserved in all cases and clientKey makes retry safe.
      //
      // ADR 0584 §Correction (FORM-429-1) — `capacity` COVERS TWO SERVER FACTS
      // and the copy used to assert one of them. A 429 means either the form
      // hit its 50 000-lead ceiling (permanent) or its quarantine budget is
      // full, and the second is reached by a FALSE POSITIVE more often than by
      // a bot — a real person whose password manager filled the decoy was told
      // "this form is at capacity", which is not true of the form and not true
      // for anyone else submitting it. The copy is now true of both, and it
      // deliberately does NOT distinguish them: telling this respondent
      // "your submission was flagged" is the spam oracle the honeypot exists
      // to deny, so the honest sentence is the one that fits both without
      // naming which. `fillErrorCapacity` carries the recovery that actually
      // exists (contact the sender) instead of "try again", which is futile in
      // the first case and unreliable in the second.
      const status = (err as { status?: number }).status;
      // FRMUX-4 — 413 is a THIRD fact, not a 400. A 400 means a field failed
      // validation ("review your answers" is actionable); a 413 means the
      // answers TOGETHER exceed the 20 000-character total, which every field
      // passed individually and which the respondent cannot see anywhere. Telling
      // them to "review" was futile in exactly the way the comment above says a
      // retry prompt must not be. Name the bound, so shortening is possible.
      setSubmitFailure(status === 429 ? 'capacity' : status === 413 ? 'tooLarge' : status === 400 ? 'rejected' : 'transient');
      setState('failed');
    }
  };

  if (state === 'done') {
    // FRMX-2 — the form unmounts on success; land focus on the confirmation
    // so keyboard/SR users aren't dropped to <body> (Notice also announces).
    // R2 F7 — "submit another": kiosk/table-top and multi-entry embeds needed a
    // remount before. Resets everything INCLUDING the idempotency key (reusing
    // it would dedupe the second submission into the first).
    return <div ref={(el) => { if (el && successRef.current !== el) { successRef.current = el; el.focus(); } }} tabIndex={-1} className={card ? 'u-grid u-gap-2 form-card-done' : 'u-grid u-gap-2'}>
      {/* ADR 1064 — the card's tick: decoration (the Notice carries the words).
          It pops in by scale only, so with reduced motion it is simply there. */}
      {card ? <span className="form-card-done__tick" aria-hidden="true"><CheckIcon size={28} /></span> : null}
      <Notice variant="success" announce={ending.message || schema.submitMessage || t('fillSuccessDefault')}>{ending.message || schema.submitMessage || t('fillSuccessDefault')}</Notice>
      {/* FRM-03 — a link the visitor may follow. The form never navigates by itself. */}
      {ending.linkUrl ? <a className="fp-btn fp-btn--primary u-w-auto" href={ending.linkUrl} rel="noopener" data-testid="form-ending-link">{t('fillEndingContinue')}</a> : null}
      <button
        type="button" className="fp-btn fp-btn--ghost u-w-auto"
        onClick={() => {
          // R2R R4/R5 — reset EVERYTHING the last fill set (incl. the resumed
          // notice, or a blank form claims restored answers) and land focus on
          // the first control instead of <body> (the kiosk flow this serves).
          setValues({}); setErrors([]); setTouched({}); setHoneypot(''); setResumed(false); setSubmitFailure('transient'); setClientKey(mintClientKey()); setState('idle'); setStepIx(0);
          const first = visibleFields(schema.fields, {})[0]?.key; // ADR 0558 — never a page break
          if (first) requestAnimationFrame(() => controlRefs.current[first]?.focus());
        }}
      >{t('fillSubmitAnother')}</button>
    </div>;
  }

  return (
    // ADR 1322 D1 — the form's public id, so consented form analysis can count it.
    <form className={card ? 'u-grid u-gap-2 form-card' : 'u-grid u-gap-2'} data-owx-form={formId} onSubmit={(e) => { void submit(e); }} noValidate>
      {hideTitle ? null : titleAs === 'h1' ? <h1 className="u-fs-16 u-m-0">{schema.title}</h1> : <h2 className="u-fs-16 u-m-0">{schema.title}</h2>}
      {/* F-G3 — the error SUMMARY. Focus still lands on the first invalid control
          (FRMX-2/RUX-1, unchanged), so this is announced via role="alert" rather
          than stealing focus; each entry links to its control for pointer users
          and for anyone who tabs back up. Listed in FIELD order so it reads as
          the form does. */}
      {resumed ? (
        <p className="u-label-sm muted u-m-0 u-flex u-gap-2 u-items-center">
          {t('fillResumedNotice')}
          <button type="button" className="fp-btn fp-btn--ghost" onClick={() => { setValues({}); setErrors([]); setTouched({}); setResumed(false); setStepIx(0); try { localStorage.removeItem(draftKey); } catch { /* best-effort */ } }}>{t('fillStartOver')}</button>
        </p>
      ) : null}
      {/* ADR 0558 — step progress. The heading holds the whole announcement
          ("Step 2 of 3: Company details", the progress in a visually-hidden
          prefix) and takes focus on every step change; the visible counter and
          bar beside it are hidden from assistive tech so it is not read twice. */}
      {multiStep ? (() => {
        const progress = t('fillStepProgress', { current: at + 1, total: steps.length });
        const StepHeading = titleAs === 'h1' && !hideTitle ? 'h2' : 'h3';
        return (
          <div className="form-steps">
            {stepLabel ? <p className="u-label-sm muted u-m-0" aria-hidden="true">{progress}</p> : null}
            <progress className="form-steps__bar" value={at + 1} max={steps.length} aria-hidden="true" />
            <StepHeading ref={stepHeadingRef} tabIndex={-1} className="u-fs-14 u-m-0 form-steps__title">
              {stepLabel ? <><span className="visually-hidden">{t('fillStepHeadingPrefix', { progress })} </span>{stepLabel}</> : progress}
            </StepHeading>
          </div>
        );
      })() : null}
      {summary.length > 0 ? (
        <div className="form-error-summary" role="alert" aria-labelledby={summaryId}>
          <p className="form-error-summary__title" id={summaryId}>{t('fillErrorSummaryTitle', { count: summary.length })}</p>
          <ul className="form-error-summary__list">
            {summary.map((p2) => (
              <li key={p2.key}>
                {/* A BUTTON, not a link: this moves focus within the page, it
                    does not navigate — and `ui/Field`'s generated ids give us no
                    stable fragment to honestly point an href at. */}
                <button type="button" className="form-error-summary__jump" onClick={() => controlRefs.current[p2.key]?.focus()}>
                  {p2.label}
                </button>{': '}{p2.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {stepFields.map((f) => {
        const err = errFor(f.key);
        // F-G1 — authored help text, wired by ui/Field through aria-describedby.
        const common = {
          label: f.label,
          required: f.required,
          // ADR 1323 D2 — a consent box's words come first, then the author's help.
          ...(f.consent
            ? { help: <><span data-owp-consent>{f.consent.text}</span>{f.description ? <><br />{f.description}</> : null}</> }
            : f.description ? { help: f.description } : {}),
          ...(err ? { error: err } : {}),
          // ADR 0951 D2 — the replay recorder refuses any page carrying this attribute.
          ...(f.sensitivity ? { 'data-owx-sensitivity': f.sensitivity } : {}),
          // Issue 6237 (WCAG 1.3.5) — the authored autofill purpose.
          ...(f.autocomplete && f.type !== 'checkbox' ? { autoComplete: f.autocomplete } : {}),
        };
        const onBlur = (): void => onBlurField(f.key);
        const ref = (el: HTMLElement | null): void => { controlRefs.current[f.key] = el; };
        if (f.type === 'hidden') return null; // ADR 1323 D1 — filled from the link, never shown
        if (f.type === 'checkbox') {
          return <CheckboxField key={f.key} ref={ref} {...common} name={f.key} checked={values[f.key] === true} onBlur={onBlur} onChange={(e) => onValue(f.key, e.target.checked)} />;
        }
        // ADR 1323 D1 — boxes for a multiple-choice question, radios for a select drawn that
        // way: one fieldset, named by its legend, one input per option.
        if (f.type === 'multiselect' || (f.type === 'select' && f.display === 'radio')) {
          const multi = f.type === 'multiselect';
          const cur = values[f.key];
          const picked = Array.isArray(cur) ? cur : [];
          const options = Array.isArray(f.options) ? f.options : [];
          const toggle = (o: string, on: boolean): void => {
            const next = on ? [...picked, o] : picked.filter((x) => x !== o);
            onValue(f.key, options.filter((x) => next.includes(x)));
          };
          return (
            <ChoiceGroup key={f.key} name={f.key} label={f.label} required={f.required} {...(f.description ? { help: f.description } : {})} {...(err ? { error: err } : {})}
              {...(f.sensitivity ? { sensitivity: f.sensitivity } : {})}>
              {(described) => options.map((o, n) => (
                <label key={o} className="field-check-label u-flex u-items-center u-gap-2 u-fs-13">
                  <input
                    type={multi ? 'checkbox' : 'radio'}
                    name={f.key}
                    value={o}
                    {...(n === 0 ? { ref } : {})}
                    {...described}
                    checked={multi ? picked.includes(o) : cur === o}
                    onBlur={onBlur}
                    onChange={(e) => (multi ? toggle(o, e.target.checked) : onValue(f.key, o))}
                  />
                  <span>{o}</span>
                </label>
              ))}
            </ChoiceGroup>
          );
        }
        if (f.type === 'select') {
          return (
            <SelectField key={f.key} ref={ref} {...common} name={f.key} value={typeof values[f.key] === 'string' ? (values[f.key] as string) : ''} onBlur={onBlur} onChange={(e) => onValue(f.key, e.target.value)}>
              <option value="">{t('fillSelectPlaceholder')}</option>
              {(Array.isArray(f.options) ? f.options : []).map((o) => <option key={o} value={o}>{o}</option>)}
            </SelectField>
          );
        }
        if (f.type === 'textarea') {
          return <TextareaField key={f.key} ref={ref} {...common} name={f.key} rows={4} value={typeof values[f.key] === 'string' ? (values[f.key] as string) : ''} onBlur={onBlur} onChange={(e) => onValue(f.key, e.target.value)} />;
        }
        const textField = (
          <TextField
            key={f.key}
            ref={ref}
            {...common}
            type={f.type === 'email' ? 'email' : f.type === 'number' ? 'number' : f.type === 'tel' ? 'tel' : f.type === 'date' ? 'date' : 'text'}
            // F9 — native constraint attrs on number fields: the browser's own
            // spinner/scrubbing respects them, and they document the bounds to
            // AT before our validation copy fires. The authored values are the
            // SAME ones both validators enforce — one source, three surfaces.
            {...(f.type === 'number' && f.min !== undefined ? { min: f.min } : {})}
            {...(f.type === 'number' && f.max !== undefined ? { max: f.max } : {})}
            {...(f.type === 'number' && f.step !== undefined ? { step: f.step } : {})}
            value={typeof values[f.key] === 'string' ? (values[f.key] as string) : ''}
            onBlur={onBlur}
            onChange={(e) => onValue(f.key, e.target.value)}
          />
        );
        // ADR 1064 — in the card, a one-line field may share a row (CSS pairs
        // consecutive short fields on wide screens; the order is unchanged).
        return card ? <div key={f.key} className="form-card__short">{textField}</div> : textField;
      })}
      {/* Honeypot — named by the server, invisible to people (ADR 0017 abuse controls). */}
      <div className="visually-hidden" aria-hidden="true">
        <input tabIndex={-1} autoComplete="off" name={schema.honeypotField} value={honeypot} onChange={(e) => setHoneypot(e.target.value)} />
      </div>
      {/* FORM-UX-10 (ADR 0584) — this Notice passed NO `announce`, so it relied
          on `role="alert"` announcing on insertion. `ui/Notice.tsx:18-21` says in
          terms that this is "widely reported" but "NOT verified here and MUST NOT
          be treated as established", citing PR 2615 as the bug that shipped from
          exactly that assumption. This is the highest-stakes of the three error
          Notices in the feature: if the assumption is wrong, a respondent using a
          screen reader presses Submit on the app's ONLY internet-facing form and
          is told nothing — while the success path beside it routes correctly
          through `GlobalLiveRegion`. Routed through the same region now, which
          also REPLACES the component's own role (never both — the DS-8
          double-announce). */}
      {state === 'failed' ? (
        <Notice
          variant="error"
          announce={t(submitFailure === 'capacity' ? 'fillErrorCapacity' : submitFailure === 'tooLarge' ? 'fillErrorTooLarge' : submitFailure === 'rejected' ? 'fillErrorRejected' : 'fillErrorGeneric')}
        >
          {t(submitFailure === 'capacity' ? 'fillErrorCapacity' : submitFailure === 'tooLarge' ? 'fillErrorTooLarge' : submitFailure === 'rejected' ? 'fillErrorRejected' : 'fillErrorGeneric')}
        </Notice>
      ) : null}
      <div className="u-flex u-gap-2 u-items-center u-wrap">
        {/* ADR 0558 — Back keeps every answer (they live in one `values` map)
            and never validates: going back to fix something must always work. */}
        {multiStep && at > 0 ? (
          <button type="button" className="fp-btn fp-btn--ghost" onClick={() => goToStep(at - 1)} disabled={state === 'submitting'}>{t('fillBack')}</button>
        ) : null}
        <button type="submit" className="fp-btn fp-btn--primary" disabled={state === 'submitting'}>
          {!isLastStep ? t('fillNext') : state === 'submitting' ? t('fillSubmitting') : (submitLabel || t('fillSubmit'))}
        </button>
      </div>
    </form>
  );
}
