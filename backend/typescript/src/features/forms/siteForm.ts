/**
 * A published form as server-rendered HTML, for a page on a workspace's own
 * custom domain (ADR 0295 / ADR 0331, correction 2026-12-15).
 *
 * That page is the semantic prerender: there is no SPA on a customer hostname,
 * and the visitor runtime script is a per-workspace switch that is off by
 * default. So the form is plain HTML posting to the page it is on, and works
 * with no script at all. The runtime, when on, only improves it
 * (`frontend/react/src/features/site/siteForm.ts`).
 *
 * It is the second RENDERER, never a second form: the definition, the validator,
 * the honeypot, the guards, the burst ceiling and the recording are the ones the
 * JSON API uses (`publicSubmit.ts`), and the words are the SPA form's words
 * (`siteFormStrings.ts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import type { BoundSite } from '../../host/boundSite.js';
import { fieldVisibility } from '../../host/formFieldConditions.js';
import {
  PUBLIC_FORM_SECTION_PARAM, publicFormAnchor,
  type FormPublishState, type PublicFormOutcome, type PublicFormPlacement, type PublicFormPort,
} from '../../host/publicFormPort.js';
import { endingFor, getForm, redirectTarget, HONEYPOT_FIELD, MAX_FIELD_LEN, isPageBreak, validateValues, type FormDef, type FormField, type Submission } from './formsService.js';
import { formsEnabledFor, resolvePublicForm, submitPublicForm, UTM_KEYS } from './publicSubmit.js';
import { issueTimingToken, timingTokenReusable } from './submitTiming.js';
import { siteFormBundle, type SiteFormT } from './siteFormStrings.js';

const log = createLogger('forms.siteForm');

/** Posted control names. A field's own name is prefixed, so no author key can
 *  collide with the form's plumbing (`owp_*`) or the decoy. */
const FIELD_PREFIX = 'f_';
const P = { token: 'owp_token', referrer: 'owp_referrer', sessionKey: 'owp_session', consentToken: 'owp_consent', timing: 'owp_timing' } as const;
/** ADR 1323 D2 — the version of a consent box's words this page showed, one per box. */
const CONSENT_VERSION_PREFIX = 'owp_cv_';
/** ADR 1289 D9 — the ad click the runtime adds at submit, after an advertising yes. */
const AD_CLICK = { gclid: 'owp_gclid', gbraid: 'owp_gbraid', wbraid: 'owp_wbraid', fbclid: 'owp_fbclid', fbclidAt: 'owp_fbclid_at' } as const;
const UTM_PREFIX = 'owp_';
const MAX_HIDDEN = 1_024;

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The values a visitor typed: strings, `true` for a ticked checkbox, and the ticked
 *  options of a multiple-choice question (ADR 1323 D1). The shape the SPA sends, so
 *  conditions and validation judge the same thing. */
type Values = Record<string, string | true | string[]>;
interface FieldProblem { key: string; label: string; message: string }
/** Where the visitor came from; carried in the form because the post replaces the URL. */
interface Attribution { referrer?: string; utm: Record<string, string> }

interface View {
  values: Values;
  token: string;
  /** FRM-06 — the signed render time (`submitTiming.ts`); absent when it cannot be signed. */
  timing?: string;
  from: Attribution;
  problems?: FieldProblem[];
  /** A failure that is not about one field. */
  banner?: string;
}

/** The form for this site, or null: missing, unpublished, feature off, or another
 *  workspace's form (a page can only show a form of the workspace that owns the
 *  domain). Throws when the read itself fails.
 *
 *  Compares the workspace (tenant), NOT the org: a page can show a form of another org
 *  in the same workspace. That is how forms on pages already behaved. Whether a page
 *  should be limited to its own org's forms is an OPEN QUESTION for the product owner;
 *  do not narrow it here without that decision. */
async function formFor(site: BoundSite, at: PublicFormPlacement): Promise<FormDef | null> {
  try {
    const form = await resolvePublicForm(at.formId);
    return form.tenantId === site.tenantId ? form : null;
  } catch (err) {
    if (err instanceof OpenwopError && err.httpStatus === 404) return null;
    throw err;
  }
}

const notice = (text: string, at: PublicFormPlacement, role: 'status' | 'alert', rest = ''): string =>
  `<div id="${esc(publicFormAnchor(at.sectionId))}" data-owp-form-notice tabindex="-1" role="${role}">\n<p>${esc(text)}</p>\n${rest}</div>\n`;

// ── markup ──────────────────────────────────────────────────────────────────

/** "Used only when …": what a visitor without the script needs to know about a
 *  conditional question, in the form's own field labels. */
function whenHint(field: FormField, form: FormDef, t: SiteFormT): string {
  const when = field.when;
  if (!when?.left) return '';
  const key = when.left.replace(/^fields\./, '');
  const label = form.fields.find((f) => f.key === key)?.label ?? key;
  const type = when.type === 'equals' && when.right === true ? 'truthy'
    : when.type === 'equals' && when.right === false ? 'falsy'
      : when.type === 'notEquals' && when.right === true ? 'falsy' : when.type;
  const value = typeof when.right === 'string' ? when.right : JSON.stringify(when.right ?? '');
  switch (type) {
    case 'truthy': return t('whenTruthy', { label });
    case 'falsy': return t('whenFalsy', { label });
    case 'equals': return t('whenEquals', { label, value });
    case 'notEquals': return t('whenNotEquals', { label, value });
    case 'contains': return t('whenContains', { label, value });
    default: return '';
  }
}

function fieldHtml(field: FormField, form: FormDef, anchor: string, view: View, t: SiteFormT): string {
  const id = `${anchor}-${field.key}`;
  // ADR 1323 D1 — a hidden field is not a question: no label, no box. Its value is the
  // link's (written by `render` from this page's own address) and the server applies the
  // fixed value either way.
  if (field.type === 'hidden') {
    const v = view.values[field.key];
    return typeof v === 'string' && v ? hidden(FIELD_PREFIX + field.key, v) : '';
  }
  const problem = view.problems?.find((p) => p.key === field.key);
  const hint = whenHint(field, form, t);
  const describedBy = [
    ...(field.consent ? [`${id}-consent`] : []),
    ...(field.description ? [`${id}-help`] : []),
    ...(hint ? [`${id}-when`] : []),
    ...(problem ? [`${id}-error`] : []),
  ].join(' ');
  const value = view.values[field.key];
  const attrs = [
    `id="${esc(id)}"`,
    `name="${esc(FIELD_PREFIX + field.key)}"`,
    // A conditional question is required only when it applies, which no plain
    // attribute can say; the server decides, and the script marks it when shown.
    ...(field.required && !field.when ? ['required'] : []),
    ...(describedBy ? [`aria-describedby="${esc(describedBy)}"`] : []),
    ...(problem ? ['aria-invalid="true"'] : []),
    // ADR 0951 D2 — the replay recorder refuses any page carrying this attribute.
    ...(field.sensitivity ? [`data-owx-sensitivity="${esc(field.sensitivity)}"`] : []),
    ...(field.autocomplete && field.type !== 'checkbox' ? [`autocomplete="${esc(field.autocomplete)}"`] : []),
  ].join(' ');
  const text = typeof value === 'string' ? value : '';
  const mark = field.required ? ' <span aria-hidden="true">*</span>' : '';
  const label = `<label for="${esc(id)}">${esc(field.label)}${mark}</label>`;
  // ADR 1323 D1 — a group of boxes (multiple choice) or of radio buttons (a select drawn
  // as radios) is one question: a fieldset named by its legend, one input per option.
  const group = (kind: 'checkbox' | 'radio', isOn: (o: string) => boolean): string => {
    const groupAttrs = [
      ...(describedBy ? [`aria-describedby="${esc(describedBy)}"`] : []),
      ...(problem ? ['aria-invalid="true"'] : []),
      ...(field.required ? ['aria-required="true"'] : []),
    ].map((a) => ` ${a}`).join('');
    return `<fieldset id="${esc(id)}"${groupAttrs}>\n<legend>${esc(field.label)}${mark}</legend>\n`
      + (field.options ?? []).map((o, n) => {
        const oid = `${id}-${n}`;
        // Only one radio of a required group needs `required`; a box group has none
        // (each box would then be required). The server judges either way.
        const req = kind === 'radio' && field.required && !field.when && n === 0 ? ' required' : '';
        return `<input type="${kind}" id="${esc(oid)}" name="${esc(FIELD_PREFIX + field.key)}" value="${esc(o)}"${isOn(o) ? ' checked' : ''}${req}> <label for="${esc(oid)}">${esc(o)}</label><br>\n`;
      }).join('')
      + '</fieldset>\n';
  };

  let control: string;
  switch (field.type) {
    case 'multiselect': {
      const picked = Array.isArray(value) ? value : [];
      control = group('checkbox', (o) => picked.includes(o));
      break;
    }
    case 'checkbox':
      control = `<input type="checkbox" ${attrs} value="true"${value === true ? ' checked' : ''}> ${label}\n`;
      break;
    case 'textarea':
      // The newline after the tag is dropped by the parser; without it a value
      // that starts with one would lose it on every round trip.
      control = `${label}<br>\n<textarea ${attrs} rows="4">\n${esc(text)}</textarea>\n`;
      break;
    case 'select':
      if (field.display === 'radio') { control = group('radio', (o) => o === text); break; }
      control = `${label}<br>\n<select ${attrs}>\n<option value="">${esc(t('selectPlaceholder'))}</option>\n`
        + (field.options ?? []).map((o) => `<option value="${esc(o)}"${o === text ? ' selected' : ''}>${esc(o)}</option>\n`).join('')
        + '</select>\n';
      break;
    default: {
      const bounds = field.type === 'number'
        ? [
          ...(field.min !== undefined ? [`min="${field.min}"`] : []),
          ...(field.max !== undefined ? [`max="${field.max}"`] : []),
          `step="${field.step ?? 'any'}"`,
        ].map((b) => ` ${b}`).join('')
        : '';
      // FRM-01 — `tel` and `date` are the native input types of the same name.
      const type = field.type === 'email' || field.type === 'number' || field.type === 'tel' || field.type === 'date' ? field.type : 'text';
      control = `${label}<br>\n<input type="${type}" ${attrs}${bounds} value="${esc(text)}">\n`;
    }
  }
  return `<div data-owp-field="${esc(field.key)}"${field.required ? ' data-owp-required' : ''}${field.type === 'multiselect' ? ' data-owp-multi' : ''}`
    + `${field.when ? ` data-owp-when="${esc(JSON.stringify(field.when))}"` : ''}>\n${control}`
    // ADR 1323 D2 — the consent words in full, under the box they belong to.
    + (field.consent ? `<p id="${esc(id)}-consent" data-owp-consent>${esc(field.consent.text)}</p>\n` : '')
    + (field.description ? `<p id="${esc(id)}-help"><small>${esc(field.description)}</small></p>\n` : '')
    + (hint ? `<p id="${esc(id)}-when" data-owp-when-hint><small>${esc(hint)}</small></p>\n` : '')
    + (problem ? `<p id="${esc(id)}-error" data-owp-error>${esc(problem.message)}</p>\n` : '')
    + '</div>\n'
    // Outside the question, so a script hiding the question never disables it; the server
    // asks for it only when the box is shown and ticked.
    + (field.consent ? hidden(CONSENT_VERSION_PREFIX + field.key, String(field.consent.version)) : '');
}

/** ADR 1323 D2 — the consent versions this page showed, as posted. */
function consentVersionsOfPost(form: FormDef, body: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of form.fields) {
    if (!f.consent) continue;
    const n = Number(posted(body, CONSENT_VERSION_PREFIX + f.key));
    if (Number.isInteger(n) && n > 0) out[f.key] = n;
  }
  return out;
}

/** ADR 0558 — the fields as plain HTML, one `<fieldset>` per step. With no
 *  script there are no pages: every step is on this one page, each named by its
 *  legend, and a conditional step says when it applies (the field hint's words).
 *  The visitor runtime hides a skipped step (`features/site/siteForm.ts`). */
function fieldsHtml(form: FormDef, anchor: string, view: View, t: SiteFormT): string {
  let html = '';
  let open = false;
  for (const f of form.fields) {
    if (!isPageBreak(f)) { html += fieldHtml(f, form, anchor, view, t); continue; }
    if (open) html += '</fieldset>\n';
    const hint = whenHint(f, form, t);
    html += `<fieldset data-owp-step="${esc(f.key)}"${f.when ? ` data-owp-when="${esc(JSON.stringify(f.when))}"` : ''}>\n<legend>${esc(f.label)}</legend>\n`
      + (hint ? `<p data-owp-when-hint><small>${esc(hint)}</small></p>\n` : '');
    open = true;
  }
  return open ? `${html}</fieldset>\n` : html;
}

const hidden = (name: string, value: string): string => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">\n`;

function formHtml(form: FormDef, at: PublicFormPlacement, view: View, t: SiteFormT): string {
  const anchor = publicFormAnchor(at.sectionId);
  const problems = view.problems ?? [];
  const summary = problems.length > 0
    ? `<div data-owp-form-errors role="alert">\n<p>${esc(problems.length === 1 ? t('summaryOne') : t('summaryMany', { count: problems.length }))}</p>\n<ul>\n`
      + problems.map((p) => `<li><a href="#${esc(`${anchor}-${p.key}`)}">${esc(p.label)}</a>: ${esc(p.message)}</li>\n`).join('')
      + '</ul>\n</div>\n'
    : view.banner ? `<div data-owp-form-errors role="alert">\n<p>${esc(view.banner)}</p>\n</div>\n` : '';
  // The post goes back to the page the form is on, at this form's anchor. Native
  // validation is off so one validator (the server's) judges every visitor, as
  // the SPA form does.
  const action = `?${PUBLIC_FORM_SECTION_PARAM}=${encodeURIComponent(at.sectionId)}#${anchor}`;
  // ADR 1322 D1 — `data-owx-form`: the form's public id (already in `/f/:formId`), for consented form analysis.
  return `<form id="${esc(anchor)}" data-owp-form data-owx-form="${esc(form.formId)}" method="post" action="${esc(action)}" tabindex="-1" novalidate>\n`
    + (at.showTitle ? `<h2>${esc(form.title)}</h2>\n` : '')
    + summary
    + fieldsHtml(form, anchor, view, t)
    // The decoy (ADR 0017): off-screen rather than `hidden`, which a bot skips.
    + `<div aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden"><input type="text" name="${esc(HONEYPOT_FIELD)}" tabindex="-1" autocomplete="off" value=""></div>\n`
    + hidden(P.token, view.token)
    // FRM-06 — `type="hidden"`: not focusable, not announced, nothing to solve.
    + (view.timing ? hidden(P.timing, view.timing) : '')
    + (view.from.referrer ? hidden(P.referrer, view.from.referrer) : '')
    + Object.entries(view.from.utm).map(([k, v]) => hidden(UTM_PREFIX + k, v)).join('')
    + `<p><button type="submit">${esc(at.submitLabel || t('submit'))}</button></p>\n</form>\n`;
}

// ── reading the request ─────────────────────────────────────────────────────

/** The page view's attribution: the site it was reached from, and its UTM tags. */
function attributionOfView(req: Request, site: BoundSite): Attribution {
  const utm: Record<string, string> = {};
  // `originalUrl`: the custom-domain guard rewrites `url` and drops the query.
  const at = req.originalUrl.indexOf('?');
  if (at >= 0) {
    const query = new URLSearchParams(req.originalUrl.slice(at + 1));
    for (const k of UTM_KEYS) { const v = query.get(k); if (v) utm[k] = v.slice(0, MAX_HIDDEN); }
  }
  let referrer: string | undefined;
  try {
    const from = new URL(req.get('referer') ?? '');
    // The SPA sends `document.referrer` as it is; a page of this same site is
    // not where the visitor came from.
    if (/^https?:$/.test(from.protocol) && from.hostname.toLowerCase() !== site.hostname) referrer = from.href.slice(0, MAX_HIDDEN);
  } catch { /* no referrer, or not a URL */ }
  return { utm, ...(referrer ? { referrer } : {}) };
}

/** ADR 1323 D1 — the hidden fields filled from this page's own address. Capped like any
 *  answer; a field whose parameter is absent posts nothing and the server applies its
 *  fixed value. */
function hiddenValuesOfView(req: Request, form: FormDef): Values {
  const values: Values = {};
  const at = req.originalUrl.indexOf('?');
  if (at < 0) return values;
  const query = new URLSearchParams(req.originalUrl.slice(at + 1));
  for (const f of form.fields) {
    const param = f.type === 'hidden' ? f.hidden?.param : undefined;
    const v = param ? query.get(param)?.trim() : undefined;
    if (v) values[f.key] = v.slice(0, MAX_FIELD_LEN);
  }
  return values;
}

/** One posted control. A repeated name (only a hand-made post has one) is ignored. */
function posted(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  return typeof v === 'string' ? v : '';
}

function attributionOfPost(body: Record<string, unknown>): Attribution {
  const utm: Record<string, string> = {};
  for (const k of UTM_KEYS) { const v = posted(body, UTM_PREFIX + k); if (v) utm[k] = v.slice(0, MAX_HIDDEN); }
  const referrer = posted(body, P.referrer).slice(0, MAX_HIDDEN);
  return { utm, ...(referrer ? { referrer } : {}) };
}

/** ADR 1323 D1 — every value posted under one name: a box group posts its name once per
 *  ticked box. Non-strings are dropped. */
function postedList(body: Record<string, unknown>, name: string): string[] {
  const v = body[name];
  const list = Array.isArray(v) ? v : v === undefined ? [] : [v];
  return list.filter((x): x is string => typeof x === 'string' && x !== '');
}

function valuesOfPost(form: FormDef, body: Record<string, unknown>): Values {
  const values: Values = {};
  for (const f of form.fields) {
    if (isPageBreak(f)) continue; // ADR 0558 — a step marker posts nothing
    if (f.type === 'multiselect') {
      const picked = postedList(body, FIELD_PREFIX + f.key);
      if (picked.length > 0) values[f.key] = picked;
      continue;
    }
    const v = posted(body, FIELD_PREFIX + f.key);
    if (f.type === 'checkbox') { if (v === 'true') values[f.key] = true; } else if (v !== '') {
      // A browser posts line breaks as CRLF; store what the SPA would.
      values[f.key] = f.type === 'textarea' ? v.replace(/\r\n/g, '\n') : v;
    }
  }
  return values;
}

/** Every problem at once, each judged by the ONE validator. `validateValues`
 *  stops at the first; a visitor with no script would otherwise fix the form one
 *  round trip at a time. */
function problemsOf(form: FormDef, values: Values, t: SiteFormT): FieldProblem[] {
  const { visible, skipped } = fieldVisibility(form.fields, values);
  const out: FieldProblem[] = [];
  for (const f of form.fields) {
    // ADR 0558 — an answer in a step the answers skip is refused by the
    // validator; say so at the question, naming the step, so it can be cleared.
    const step = skipped.get(f.key);
    if (step !== undefined && values[f.key] !== undefined) {
      out.push({ key: f.key, label: f.label, message: t('errStepSkipped', { step: form.fields.find((x) => x.key === step)?.label ?? step }) });
      continue;
    }
    if (!visible.has(f.key)) continue;
    const { when: _judgedAbove, ...alone } = f;
    const value = values[f.key];
    try {
      validateValues({ ...form, fields: [alone] }, value === undefined ? {} : { [f.key]: value });
    } catch (err) {
      const d: Record<string, unknown> | null = err instanceof OpenwopError ? err.details ?? {} : null;
      // A refusal of the whole body (its size) is not this field's problem.
      if (d === null || d.field !== f.key) continue;
      const message = value === undefined || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0) ? t('errRequired')
        : typeof value === 'string' && value.length > MAX_FIELD_LEN ? t('errTooLong')
          : typeof d.min === 'number' ? t('errMin', { min: d.min })
            : typeof d.max === 'number' ? t('errMax', { max: d.max })
              : typeof d.step === 'number' ? t('errStep', { step: d.step })
                : f.type === 'number' ? t('errNumber') : f.type === 'email' ? t('errEmail') : f.type === 'select' || f.type === 'multiselect' ? t('errEnum')
                  : f.type === 'tel' ? t('errPhone') : f.type === 'date' ? t('errDate') : t('errRequired');
      // ADR 1323 D1 — the author's own words, when they wrote some, for any failed check.
      out.push({ key: f.key, label: f.label, message: f.errorMessage ?? message });
    }
  }
  return out;
}

const TOKEN = /^[A-Za-z0-9-]{8,64}$/;

/** The at-most-once key: this rendering of the form plus the answers. A double
 *  click, a retry or a refresh of the thank-you page replays the same lead; going
 *  Back and changing an answer sends a new one. */
/** FRM-06 — the timing token a render carries: the posted one while it is still
 *  this host's and unexpired, else a fresh one. */
function timingOf(formId: string, postedToken: string | undefined): { timing?: string } {
  const timing = postedToken && timingTokenReusable(formId, postedToken) ? postedToken : issueTimingToken(formId);
  return timing ? { timing } : {};
}

function clientKeyOf(token: string, values: Values): string {
  return createHash('sha256').update(`${token}\n${JSON.stringify(Object.entries(values))}`).digest('hex');
}

// ── the port ────────────────────────────────────────────────────────────────

async function render(req: Request, site: BoundSite, at: PublicFormPlacement): Promise<string> {
  const t = siteFormBundle(at.locale);
  try {
    const form = await formFor(site, at);
    if (!form) return notice(t('unavailable'), at, 'status');
    return formHtml(form, at, { values: hiddenValuesOfView(req, form), token: randomUUID(), ...timingOf(form.formId, undefined), from: attributionOfView(req, site) }, t);
  } catch (err) {
    // A failed read is not "this form is gone"; say what is true of each.
    log.warn('site_form_unreadable', { tenantId: site.tenantId, formId: at.formId, error: err instanceof Error ? err.message : String(err) });
    return notice(t('loadFailed'), at, 'alert');
  }
}

async function submit(req: Request, site: BoundSite, at: PublicFormPlacement, bodyStatus?: number): Promise<PublicFormOutcome> {
  const t = siteFormBundle(at.locale);
  let form: FormDef | null;
  try {
    form = await formFor(site, at);
  } catch (err) {
    log.warn('site_form_unreadable', { tenantId: site.tenantId, formId: at.formId, error: err instanceof Error ? err.message : String(err) });
    return { status: 503, html: notice(t('errorGeneric'), at, 'alert') };
  }
  // Unpublished or deleted since the page was opened: nothing was recorded.
  if (!form) return { status: 404, html: notice(t('unavailable'), at, 'alert') };

  const body = (req.body ?? {}) as Record<string, unknown>;
  const given = posted(body, P.token);
  const token = TOKEN.test(given) ? given : randomUUID();
  const values = bodyStatus === undefined ? valuesOfPost(form, body) : {};
  // A re-rendered form (a validation error) keeps the token it was posted with,
  // so the clock runs from the FIRST render and a quick correction is not held.
  const view: View = { values, token, ...timingOf(form.formId, posted(body, P.timing)), from: attributionOfPost(body) };
  if (bodyStatus !== undefined) {
    return { status: bodyStatus, html: formHtml(form, at, { ...view, banner: t(bodyStatus === 413 ? 'errorTooLarge' : 'errorRejected') }, t) };
  }
  const problems = problemsOf(form, values, t);
  if (problems.length > 0) return { status: 400, html: formHtml(form, at, { ...view, problems }, t) };

  let submission: Submission;
  try {
    submission = await submitPublicForm(req, form, {
      values: { ...values, [HONEYPOT_FIELD]: posted(body, HONEYPOT_FIELD) },
      clientKey: clientKeyOf(token, values),
      ...(view.from.referrer ? { referrer: view.from.referrer } : {}),
      utm: view.from.utm,
      // Only the runtime fills these, and only when the visitor's decision allows
      // it; the submission path checks consent again before linking anything.
      ...(posted(body, P.sessionKey) ? { sessionKey: posted(body, P.sessionKey) } : {}),
      ...(posted(body, P.consentToken) ? { consentToken: posted(body, P.consentToken) } : {}),
      ...(posted(body, P.timing) ? { timing: posted(body, P.timing) } : {}),
      consentVersions: consentVersionsOfPost(form, body),
      // Shape-checked by `adClickOf`, and kept only with a verified consent token.
      adClick: Object.fromEntries(Object.entries(AD_CLICK).map(([k, name]) => [k, posted(body, name)]).filter(([, v]) => v)),
      // ADR 0948 D13 — set by the page's server, never read from the post.
      ...(at.context ? { context: { ...at.context } } : {}),
    });
  } catch (err) {
    const status = err instanceof OpenwopError ? err.httpStatus : 500;
    // ADR 1323 D2 — the words changed after this page was drawn: show the new words with
    // the box unticked, and say why at the box. Nothing was stored.
    const changed = err instanceof OpenwopError && err.details?.reason === 'consent_text_changed' && Array.isArray(err.details.fields) ? err.details.fields as string[] : null;
    if (changed) {
      const unticked = Object.fromEntries(Object.entries(values).filter(([k]) => !changed.includes(k)));
      const problems = form.fields.filter((f) => changed.includes(f.key)).map((f) => ({ key: f.key, label: f.label, message: t('errConsentChanged') }));
      return { status: 409, html: formHtml(form, at, { ...view, values: unticked, problems }, t) };
    }
    if (status >= 500) log.error('site_form_submit_failed', { tenantId: site.tenantId, formId: form.formId, error: err instanceof Error ? err.message : String(err) });
    const banner = t(status === 429 ? 'errorCapacity' : status === 413 ? 'errorTooLarge' : status >= 500 ? 'errorGeneric' : 'errorRejected');
    return { status, html: formHtml(form, at, { ...view, banner }, t) };
  }
  // "Submit another" is a link back to the page without the post, so it starts a
  // fresh form with a fresh token.
  // FRM-03 — the ending this visitor's answers reached, with its link if it has one.
  const ending = endingFor(form, submission.values);
  const redirect = await redirectTarget(form, ending);
  const link = ending.linkUrl ? `<p><a href="${esc(ending.linkUrl)}" rel="noopener" data-owp-form-ending-link>${esc(t('endingContinue'))}</a></p>\n` : '';
  // ADR 1289 D10 — the lead's event id, for the page's ad tag to report the lead in the
  // browser under the same id the server conversion uses (campaign-connectors
  // `leadEventId`), so the platform counts it once. Only for a clean submission whose
  // post carried a consent token (the runtime sends one only under a yes, and the tag
  // loads only under an advertising yes), and never on a redirect. It names only the
  // visitor's own submission.
  const lead = !redirect && !submission.flagged && posted(body, P.consentToken)
    ? `<span hidden data-owp-lead="${esc(`form:${submission.submissionId}`)}"></span>\n` : '';
  return { status: 200, html: notice(ending.message || t('successDefault'), at, 'status', `${link}<p><a href="?">${esc(t('submitAnother'))}</a></p>\n${lead}`), ...(redirect ? { redirect } : {}), submissionId: submission.submissionId };
}

async function state(tenantId: string, orgId: string, formId: string): Promise<FormPublishState> {
  if (!await formsEnabledFor(tenantId)) return 'unknown';
  return (await getForm(tenantId, orgId, formId))?.status ?? 'missing';
}

export const siteFormPort: PublicFormPort = { render, submit, state };
