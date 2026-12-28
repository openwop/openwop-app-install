/**
 * What a reader of a published site sees when a rate limit refuses the page (ADR 0295,
 * correction 2026-12-27): a sentence in their language, not an error envelope.
 */
import type { Request, Response } from 'express';

const BUSY: Record<string, { title: string; text: string }> = {
  en: { title: 'This site is very busy', text: 'Please wait a minute, then load the page again.' },
  es: { title: 'Este sitio está muy ocupado', text: 'Espera un minuto y vuelve a cargar la página.' },
  fr: { title: 'Ce site est très sollicité', text: 'Patientez une minute, puis rechargez la page.' },
  pt: { title: 'Este site está muito ocupado', text: 'Aguarde um minuto e carregue a página novamente.' },
};

/** Answers 429 with the page. False, and nothing sent, when the client takes no HTML. */
export function sendBusyPage(req: Request, res: Response, language?: string): boolean {
  if (!req.accepts('html')) return false;
  const lang = [language?.split('-')[0], req.acceptsLanguages(Object.keys(BUSY)) || undefined].find((l) => l !== undefined && Object.hasOwn(BUSY, l)) ?? 'en';
  const { title, text } = BUSY[lang]!;
  if (!res.hasHeader('Retry-After')) res.setHeader('Retry-After', '60');
  res.setHeader('Cache-Control', 'no-store');
  res.status(429).type('html').send(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`);
  return true;
}
