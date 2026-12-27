/**
 * The words of the server-rendered public form (`siteForm.ts`), in the page's
 * locale. Feature-local catalog, the `email/publicPageStrings.ts` pattern.
 *
 * The same sentences the SPA's form shows (`forms` `fill*` and the `runs` field
 * errors), pinned to those catalogs by `test/site-form-strings-parity.test.ts`:
 * a visitor must not read a different answer because of the hostname.
 */
import { negotiateLocale } from '../../host/i18n/index.js';

export const SITE_FORM_LOCALES = ['en', 'es', 'fr', 'pt-BR'] as const;
export type SiteFormLocale = typeof SITE_FORM_LOCALES[number];

export const SITE_FORM_STRINGS = {
  successDefault: {
    en: 'Thanks — your submission was received.',
    es: 'Gracias — recibimos su envío.',
    fr: 'Merci — votre soumission a bien été reçue.',
    'pt-BR': 'Obrigado — recebemos seu envio.',
  },
  submitAnother: {
    en: 'Submit another response', es: 'Enviar otra respuesta', fr: 'Envoyer une autre réponse', 'pt-BR': 'Enviar outra resposta',
  },
  endingContinue: { en: 'Continue', es: 'Continuar', fr: 'Continuer', 'pt-BR': 'Continuar' },
  submit: { en: 'Submit', es: 'Enviar', fr: 'Envoyer', 'pt-BR': 'Enviar' },
  selectPlaceholder: { en: 'Choose…', es: 'Elegir…', fr: 'Choisir…', 'pt-BR': 'Escolher…' },
  unavailable: {
    en: 'This form isn’t available right now. If you followed a link, it may have been removed or unpublished.',
    es: 'Este formulario no está disponible ahora mismo. Si llegaste desde un enlace, es posible que se haya eliminado o dejado de publicar.',
    fr: 'Ce formulaire n’est pas disponible pour le moment. Si vous avez suivi un lien, il a peut-être été supprimé ou dépublié.',
    'pt-BR': 'Este formulário não está disponível no momento. Se você veio por um link, ele pode ter sido removido ou despublicado.',
  },
  loadFailed: {
    en: 'This form couldn’t be loaded right now.',
    es: 'No se pudo cargar este formulario ahora.',
    fr: 'Ce formulaire n’a pas pu être chargé pour le moment.',
    'pt-BR': 'Não foi possível carregar este formulário agora.',
  },
  errorGeneric: {
    en: 'Something went wrong sending your submission. Please try again.',
    es: 'Algo salió mal al enviar. Inténtelo de nuevo.',
    fr: 'Une erreur est survenue lors de l’envoi. Veuillez réessayer.',
    'pt-BR': 'Algo deu errado ao enviar. Tente novamente.',
  },
  errorCapacity: {
    en: 'This form isn’t accepting submissions right now, so your answers weren’t saved. Please contact whoever shared this form with you.',
    es: 'Este formulario no acepta envíos en este momento, por lo que tus respuestas no se guardaron. Contacta a quien te compartió este formulario.',
    fr: 'Ce formulaire n’accepte pas de réponses pour le moment, vos réponses n’ont donc pas été enregistrées. Contactez la personne qui vous a transmis ce formulaire.',
    'pt-BR': 'Este formulário não está aceitando envios no momento, então suas respostas não foram salvas. Entre em contato com quem compartilhou este formulário com você.',
  },
  errorTooLarge: {
    en: 'Your answers add up to more than 20,000 characters in total, so they couldn’t be accepted. Please shorten the longest ones and try again.',
    es: 'Tus respuestas suman más de 20.000 caracteres en total, por lo que no se pudieron aceptar. Acorta las más largas e inténtalo de nuevo.',
    fr: 'Vos réponses totalisent plus de 20 000 caractères ; elles n’ont donc pas pu être acceptées. Raccourcissez les plus longues et réessayez.',
    'pt-BR': 'Suas respostas somam mais de 20.000 caracteres no total, por isso não puderam ser aceitas. Encurte as mais longas e tente novamente.',
  },
  errorRejected: {
    en: 'Your submission couldn’t be accepted — please review your answers and try again.',
    es: 'Tu envío no pudo aceptarse — revisa tus respuestas e inténtalo de nuevo.',
    fr: 'Votre envoi n’a pas pu être accepté — vérifiez vos réponses et réessayez.',
    'pt-BR': 'Seu envio não pôde ser aceito — revise suas respostas e tente novamente.',
  },
  summaryOne: {
    en: 'Fix 1 field before submitting:', es: 'Corrige 1 campo antes de enviar:', fr: 'Corrigez 1 champ avant d’envoyer :', 'pt-BR': 'Corrija 1 campo antes de enviar:',
  },
  summaryMany: {
    en: 'Fix {{count}} fields before submitting:', es: 'Corrige {{count}} campos antes de enviar:', fr: 'Corrigez {{count}} champs avant d’envoyer :', 'pt-BR': 'Corrija {{count}} campos antes de enviar:',
  },
  errRequired: { en: 'This field is required.', es: 'Este campo es obligatorio.', fr: 'Ce champ est obligatoire.', 'pt-BR': 'Este campo é obrigatório.' },
  errMin: { en: 'Must be at least {{min}}.', es: 'Debe ser al menos {{min}}.', fr: 'Doit être au moins {{min}}.', 'pt-BR': 'Deve ser no mínimo {{min}}.' },
  errMax: { en: 'Must be at most {{max}}.', es: 'Debe ser como máximo {{max}}.', fr: 'Doit être au plus {{max}}.', 'pt-BR': 'Deve ser no máximo {{max}}.' },
  errStep: { en: 'Must be in steps of {{step}}.', es: 'Debe ir en pasos de {{step}}.', fr: 'Doit aller par pas de {{step}}.', 'pt-BR': 'Deve seguir passos de {{step}}.' },
  errNumber: { en: 'Enter a number.', es: 'Introduzca un número.', fr: 'Saisissez un nombre.', 'pt-BR': 'Digite um número.' },
  errTooLong: { en: 'Keep this under 5,000 characters.', es: 'Manténlo por debajo de 5.000 caracteres.', fr: 'Limitez ce champ à 5 000 caractères.', 'pt-BR': 'Mantenha abaixo de 5.000 caracteres.' },
  errEnum: { en: 'Choose one of the listed values.', es: 'Elija uno de los valores listados.', fr: 'Choisissez une des valeurs proposées.', 'pt-BR': 'Escolha um dos valores listados.' },
  errEmail: { en: 'Enter a valid email address.', es: 'Introduzca un correo electrónico válido.', fr: 'Saisissez une adresse e-mail valide.', 'pt-BR': 'Digite um e-mail válido.' },
  errPhone: { en: 'Enter a phone number, for example +1 555 010 0199.', es: 'Introduzca un número de teléfono, por ejemplo +34 600 000 000.', fr: 'Saisissez un numéro de téléphone, par exemple +33 6 00 00 00 00.', 'pt-BR': 'Digite um número de telefone, por exemplo +55 11 90000 0000.' },
  errDate: { en: 'Enter a date.', es: 'Introduzca una fecha.', fr: 'Saisissez une date.', 'pt-BR': 'Digite uma data.' },
  // Only here: without a script the page cannot hide a conditional question, so
  // each one says when its answer is used (an unused answer is dropped).
  whenTruthy: {
    en: 'Used only when “{{label}}” is answered.', es: 'Solo se usa si respondes «{{label}}».', fr: 'Utilisé uniquement si vous répondez à « {{label}} ».', 'pt-BR': 'Usado somente quando “{{label}}” é respondido.',
  },
  whenFalsy: {
    en: 'Used only when “{{label}}” is left empty.', es: 'Solo se usa si dejas «{{label}}» sin responder.', fr: 'Utilisé uniquement si « {{label}} » reste vide.', 'pt-BR': 'Usado somente quando “{{label}}” fica em branco.',
  },
  whenEquals: {
    en: 'Used only when “{{label}}” is “{{value}}”.', es: 'Solo se usa si «{{label}}» es «{{value}}».', fr: 'Utilisé uniquement si « {{label}} » vaut « {{value}} ».', 'pt-BR': 'Usado somente quando “{{label}}” é “{{value}}”.',
  },
  whenNotEquals: {
    en: 'Used only when “{{label}}” is not “{{value}}”.', es: 'Solo se usa si «{{label}}» no es «{{value}}».', fr: 'Utilisé uniquement si « {{label}} » n’est pas « {{value}} ».', 'pt-BR': 'Usado somente quando “{{label}}” não é “{{value}}”.',
  },
  whenContains: {
    en: 'Used only when “{{label}}” contains “{{value}}”.', es: 'Solo se usa si «{{label}}» contiene «{{value}}».', fr: 'Utilisé uniquement si « {{label}} » contient « {{value}} ».', 'pt-BR': 'Usado somente quando “{{label}}” contém “{{value}}”.',
  },
  // ADR 0558 — only here too: without a script every step is on one page, so a
  // question in a step the visitor's answers skip can still be filled, and the
  // server refuses it (never drops it) with this message beside the question.
  errStepSkipped: {
    en: 'Your answers skip the step “{{step}}”, so this question doesn’t apply. Clear it to submit.',
    es: 'Tus respuestas omiten el paso «{{step}}», así que esta pregunta no aplica. Bórrala para enviar.',
    fr: 'Vos réponses sautent l’étape « {{step}} », cette question ne s’applique donc pas. Effacez-la pour envoyer.',
    'pt-BR': 'Suas respostas pulam a etapa “{{step}}”, então esta pergunta não se aplica. Apague-a para enviar.',
  },
  // ADR 1323 D2 — the consent words changed after the page was opened.
  errConsentChanged: {
    en: 'The wording of this consent has changed. Read it again, and tick the box if you agree.',
    es: 'El texto de este consentimiento ha cambiado. Léelo de nuevo y marca la casilla si estás de acuerdo.',
    fr: 'Le texte de ce consentement a changé. Relisez-le et cochez la case si vous êtes d’accord.',
    'pt-BR': 'O texto deste consentimento mudou. Leia de novo e marque a caixa se concordar.',
  },
} as const satisfies Record<string, Record<SiteFormLocale, string>>;

export type SiteFormKey = keyof typeof SITE_FORM_STRINGS;
export type SiteFormT = (key: SiteFormKey, values?: Record<string, string | number>) => string;

/** The catalog for a page's locale (`fr-CA` reads French); English otherwise. */
export function siteFormBundle(pageLocale: string): SiteFormT {
  const locale = negotiateLocale(pageLocale, SITE_FORM_LOCALES, 'en') as SiteFormLocale;
  return (key, values = {}) => {
    const text: string = SITE_FORM_STRINGS[key][locale];
    // One pass, so a `{{…}}` inside an author's label is never expanded again.
    return text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
  };
}
