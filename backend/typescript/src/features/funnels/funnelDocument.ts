/**
 * ADR 0948 D13 (P6b, Campaign Studio FUN-03) — a funnel on the client's own domain.
 *
 * `middleware/customDomain.ts` rewrites `/fn/:slug`, `/fn/:slug/:ix` and
 * `/fn/:slug/next` on a bound host to the routes here. Each step is its page, drawn
 * by the publishing prerender with this step's address as the canonical and share
 * URL, and closed by the step's own links:
 *
 *  - Works with script off. "Continue" is a link to `/fn/:slug/next?from=…`,
 *    answered with a 303 to the step the funnel's rules pick. A form on the step
 *    posts to the step's page, and a clean post moves on with its submission, as
 *    the SPA does.
 *  - ONE resolver. Every answer comes from the same `funnelEntry` /
 *    `funnelStepAt` / `funnelAdvance` the JSON routes call (`routes.ts`), so rules,
 *    step tests, held submissions and the consent read cannot differ between the
 *    two doors.
 *  - Money steps stay on the platform address. Checkout and the after-purchase
 *    offers need the application (the order capability rides headers), so a step
 *    of that kind answers a 303 to the platform viewer, with the link tags and
 *    never a visitor key. With no configured platform address it is a 404.
 *  - Only on a bound custom domain whose org is the funnel's. Elsewhere, 404.
 *
 * No visitor key rides these links, so a visit here is anonymous: no events, no
 * step-test assignment beyond the default, and no kept place (ADR 1326 D2), the
 * same as the JSON routes without a consented key.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { boundSiteOf, boundSiteOrigin, type BoundSite } from '../../host/boundSite.js';
import { PUBLIC_FORM_SECTION_PARAM, publicFormPort, type PublicFormOutcome, type PublicFormPlacement } from '../../host/publicFormPort.js';
import { sendError } from '../../middleware/errorEnvelope.js';
import { createLogger } from '../../observability/logger.js';
import { configuredPublicBaseUrl, publicBaseUrl } from '../featureRoute.js';
import { prerenderDisabled, prerenderPage, type PrerenderResult } from '../publishing/prerenderService.js';
import { sendPrerenderHtml } from '../publishing/siteRuntime.js';
import { escapeHtml } from '../publishing/sectionHtml.js';
import { MONEY_STEP_KINDS, type Funnel, type PublicFunnelStep } from './funnelsService.js';
import type { FunnelAnswer } from './routes.js';

const log = createLogger('funnels.document');

/** The resolver the JSON routes use (passed in, so this module imports no routes). */
export interface FunnelDoor {
  entry(req: Request): Promise<FunnelAnswer>;
  stepAt(req: Request, rawIx: string): Promise<FunnelAnswer>;
  advance(req: Request): Promise<FunnelAnswer>;
}

/** The step links' words, in the viewer's own wording (`i18n/*.ts` viewerContinue,
 *  viewerBack, viewerCompleteBody), by the page's negotiated locale. */
const WORDS = {
  en: { continue: 'Continue', back: 'Back', steps: 'Funnel steps', done: 'Thanks — you’ve reached the end of this funnel.' },
  fr: { continue: 'Continuer', back: 'Retour', steps: 'Étapes du funnel', done: 'Merci — vous avez atteint la fin de ce funnel.' },
  es: { continue: 'Continuar', back: 'Atrás', steps: 'Pasos del funnel', done: 'Gracias — ha llegado al final de este funnel.' },
  'pt-BR': { continue: 'Continuar', back: 'Voltar', steps: 'Etapas do funil', done: 'Obrigado — você chegou ao fim deste funil.' },
} as const;
type Words = (typeof WORDS)[keyof typeof WORDS];

function wordsFor(locale: string): Words {
  if (locale in WORDS) return WORDS[locale as keyof typeof WORDS];
  const lang = locale.split('-')[0];
  if (lang === 'pt') return WORDS['pt-BR'];
  return lang in WORDS ? WORDS[lang as keyof typeof WORDS] : WORDS.en;
}

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id'] as const;
const MAX_TAG = 200;

/** The link tags of this request: its query on a GET, the form's own hidden
 *  copies on a POST (the post address replaces the page's query). */
function tagsOf(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const body = req.method === 'POST' ? (req.body ?? {}) as Record<string, unknown> : null;
  for (const k of UTM_KEYS) {
    const v = body ? body[`owp_${k}`] : req.query[k];
    if (typeof v === 'string' && v) out[k] = v.slice(0, MAX_TAG);
  }
  return out;
}

const enc = encodeURIComponent;

/** The step's address on the client's domain (the entry is `/fn/:slug`). */
export function funnelStepPath(slug: string, ix: number): string {
  return ix === 0 ? `/fn/${enc(slug)}` : `/fn/${enc(slug)}/${ix}`;
}

function withQuery(path: string, q: Record<string, string>): string {
  const s = new URLSearchParams(q).toString();
  return s ? `${path}?${s}` : path;
}

/** "Continue": the advance, with the tags (and the submission that completed it). */
function nextHref(slug: string, stepId: string, tags: Record<string, string>, submissionId?: string): string {
  return withQuery(`/fn/${enc(slug)}/next`, { from: stepId, ...(submissionId ? { submission: submissionId } : {}), ...tags });
}

function stepNav(w: Words, slug: string, step: PublicFunnelStep, tags: Record<string, string>): string {
  const back = step.ix > 0 ? `<a href="${escapeHtml(withQuery(funnelStepPath(slug, step.ix - 1), tags))}" data-owp-funnel-back>${escapeHtml(w.back)}</a>\n` : '';
  return `<nav data-owp-funnel-nav aria-label="${escapeHtml(w.steps)}">\n<p>\n${back}`
    + `<a href="${escapeHtml(nextHref(slug, step.stepId, tags))}" rel="nofollow" data-owp-funnel-continue>${escapeHtml(w.continue)}</a>\n</p>\n</nav>\n`;
}

function doneNotice(w: Words, funnel: Funnel): string {
  const cta = funnel.completionCta
    ? `<p><a href="${escapeHtml(funnel.completionCta.url)}" rel="noopener" data-owp-funnel-cta>${escapeHtml(funnel.completionCta.label)}</a></p>\n`
    : '';
  return `<section data-owp-funnel-done role="status">\n<p>${escapeHtml(w.done)}</p>\n${cta}</section>\n`;
}

/** The bound site that may serve this org's funnel here, else null. */
function siteFor(req: Request, res: Response): BoundSite | null {
  const site = boundSiteOf(res);
  return site && site.orgId === req.params.orgId && !prerenderDisabled() ? site : null;
}

/** A money step: the platform viewer at that step, with the tags; null when this
 *  deployment names no platform address. */
function platformStepUrl(orgId: string, slug: string, ix: number, tags: Record<string, string>): string | null {
  const base = configuredPublicBaseUrl();
  return base ? withQuery(`${base}/fn/${enc(orgId)}/${enc(slug)}`, { step: String(ix), ...tags }) : null;
}

async function send(res: Response, out: PrerenderResult, status = 200): Promise<void> {
  res.status(status);
  res.setHeader('Content-Language', out.locale);
  res.vary('Accept-Language, Accept-Encoding');
  // A funnel step's links carry the request's tags, and a form step a per-visit
  // token: never a shared copy.
  res.setHeader('Cache-Control', 'private, no-cache');
  await sendPrerenderHtml(res, out.html);
}

type FormRender = (at: PublicFormPlacement) => Promise<string>;

/** Draw `step` of `funnel` as its page. `extra` replaces the step's links (the
 *  finished notice). Null when the page cannot be drawn. */
async function drawStep(
  req: Request, res: Response, funnel: Funnel, step: PublicFunnelStep, extra: ((w: Words) => string) | null, renderForm: FormRender | undefined,
): Promise<PrerenderResult | null> {
  const slug = funnel.slug;
  const origin = boundSiteOrigin(res) ?? '';
  const canonicalIx = extra ? 0 : step.ix;
  const tags = tagsOf(req);
  // The words follow the page's negotiated locale, which is known only after the
  // render: draw the links with a marker and fill it in once.
  const MARK = '<!--owp-funnel-nav-->';
  const out = await prerenderPage(
    funnel.orgId, step.pageSlug, publicBaseUrl(req), req.headers['accept-language'], process.env.OPENWOP_PUBLIC_SITE_NAME,
    boundSiteOrigin(res), renderForm, undefined, undefined,
    { canonicalUrl: `${origin}${funnelStepPath(slug, canonicalIx)}`, afterMain: MARK },
  );
  if (out === null) return null;
  const w = wordsFor(out.locale);
  const nav = extra ? extra(w) : stepNav(w, slug, step, tags);
  return { ...out, html: out.html.replace(MARK, () => nav) };
}

export function registerFunnelDocumentRoutes(app: RouteDeps['app'], PUB: string, door: FunnelDoor): void {
  const unavailable = (res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    sendError(res, 404, 'not_found', 'Not found.');
  };

  /** Draw an answer: the step, a money step's hand-off, or the finished notice. */
  const show = async (req: Request, res: Response, site: BoundSite, a: FunnelAnswer): Promise<void> => {
    const forms = publicFormPort();
    const formsFor = (step: PublicFunnelStep): FormRender | undefined =>
      forms ? (at) => forms.render(req, site, { ...at, context: step.formContext }) : undefined;
    if (a.complete) {
      if (!a.completed) { unavailable(res); return; }
      const out = await drawStep(req, res, a.funnel, a.completed, (w) => doneNotice(w, a.funnel), undefined);
      if (out === null) { unavailable(res); return; }
      await send(res, out);
      return;
    }
    const step = a.step;
    if (!step) { unavailable(res); return; }
    if ((MONEY_STEP_KINDS as readonly string[]).includes(step.kind)) {
      const there = platformStepUrl(a.funnel.orgId, a.funnel.slug, step.ix, tagsOf(req));
      if (!there) { unavailable(res); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(303, there);
      return;
    }
    const out = await drawStep(req, res, a.funnel, step, null, formsFor(step));
    if (out === null) { unavailable(res); return; }
    await send(res, out);
  };

  const get = (pick: (req: Request) => Promise<FunnelAnswer>) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const site = siteFor(req, res);
    if (!site) { unavailable(res); return; }
    try {
      await show(req, res, site, await pick(req));
    } catch (err) { res.setHeader('Cache-Control', 'no-store'); next(err); }
  };

  // `next` before `:stepIx`, so the word is never read as a step.
  app.get(`${PUB}/:slug/prerender-next`, async (req: Request, res: Response, next: NextFunction) => {
    const site = siteFor(req, res);
    if (!site) { unavailable(res); return; }
    try {
      const a = await door.advance(req);
      if (a.complete) { await show(req, res, site, a); return; }
      if (!a.step) { unavailable(res); return; }
      // The address names the step the rules picked, so Back, a refresh and a
      // shared link all land there (the post/redirect/get shape).
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(303, withQuery(funnelStepPath(a.funnel.slug, a.step.ix), tagsOf(req)));
    } catch (err) { res.setHeader('Cache-Control', 'no-store'); next(err); }
  });
  app.get(`${PUB}/:slug/prerender`, get((req) => door.entry(req)));
  app.get(`${PUB}/:slug/prerender/:stepIx`, get((req) => door.stepAt(req, req.params.stepIx)));

  // A form on a step, posted to the step's page (`formPostRewrite`). The form is
  // the one the named SECTION of the step's page holds, never one the request
  // names. A clean post moves on with its submission; an error redraws the step.
  const formBody = express.urlencoded({ extended: false, limit: '256kb', parameterLimit: 200 });
  const post = (pick: (req: Request) => Promise<FunnelAnswer>) => (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    const site = siteFor(req, res);
    const forms = publicFormPort();
    if (!site || !forms) { unavailable(res); return; }
    const wanted = new URLSearchParams(req.originalUrl.split('?')[1] ?? '').get(PUBLIC_FORM_SECTION_PARAM);
    const answer = async (bodyStatus?: number): Promise<void> => {
      const a = await pick(req);
      const step = a.step;
      if (!step || (MONEY_STEP_KINDS as readonly string[]).includes(step.kind)) {
        sendError(res, 404, 'not_found', 'That form is no longer on this page, so nothing was sent.');
        return;
      }
      let outcome: PublicFormOutcome | null = null;
      const out = await drawStep(req, res, a.funnel, step, null, async (at) => {
        const placed = { ...at, context: step.formContext };
        if (outcome !== null || at.sectionId !== wanted) return forms.render(req, site, placed);
        outcome = await forms.submit(req, site, placed, bodyStatus);
        return outcome.html;
      });
      const taken = outcome as PublicFormOutcome | null; // assigned in the callback, which the compiler does not follow
      if (out === null || taken === null) {
        sendError(res, 404, 'not_found', 'That form is no longer on this page, so nothing was sent.');
        return;
      }
      // FRM-03 — the form's own ending sends the visitor to the client's domain.
      if (taken.redirect) { res.redirect(303, taken.redirect); return; }
      if (taken.status === 200 && taken.submissionId) {
        log.info('funnel_document_form_advanced', { funnelId: a.funnel.funnelId, stepId: step.stepId });
        res.redirect(303, nextHref(a.funnel.slug, step.stepId, tagsOf(req), taken.submissionId));
        return;
      }
      await send(res, out, taken.status);
    };
    formBody(req, res, (err?: unknown) => {
      const status = err === undefined || err === null ? undefined : (err as { status?: unknown }).status === 413 ? 413 : 400;
      answer(status).catch(next);
    });
  };
  app.post(`${PUB}/:slug/prerender`, post((req) => door.entry(req)));
  app.post(`${PUB}/:slug/prerender/:stepIx`, post((req) => door.stepAt(req, req.params.stepIx)));
}
