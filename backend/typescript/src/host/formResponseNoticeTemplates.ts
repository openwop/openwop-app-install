/**
 * ADR 0330 addition A1 (Campaign Studio FRM-11) — the email copy of a form's
 * new-response alert, as a registered transactional kind (the `approval.notice`
 * pattern, ADR 0905 D6). It names the form and links to it. It never carries an
 * answer or the person's name: the email leaves the submissions' access rule, so a
 * lead's details stay in the app.
 */
import { registerTransactionalTemplate, type TransactionalTemplate } from './transactionalEmail.js';

export const FORM_RESPONSE_NOTICE_KIND = 'form.response-notice';
/** The forms feature's per-hour email cap, named here so host/ never imports a feature. */
export const FORM_ALERT_EMAILS_PER_HOUR = 20;

export interface FormResponseNoticeData {
  formTitle: string;
  formUrl: string;
  /** The last email this hour for a busy form: say that later responses are app-only. */
  last?: { max: number };
}

export const formResponseNoticeTemplate: TransactionalTemplate<FormResponseNoticeData> = {
  kind: FORM_RESPONSE_NOTICE_KIND,
  catalog: {
    en: { subject: 'New response: {{title}}', body: 'Someone filled in “{{title}}”. The answers are in the app, not in this email.', open: 'Open the form: {{url}}', last: 'This form has had more than {{max}} responses in the last hour, so no more emails are sent for it until the next hour. Every response is in the app.', why: 'You get this because this form tells you about new responses and your email notifications are on.' },
    es: { subject: 'Nueva respuesta: {{title}}', body: 'Alguien completó «{{title}}». Las respuestas están en la app, no en este correo.', open: 'Abrir el formulario: {{url}}', last: 'Este formulario ha recibido más de {{max}} respuestas en la última hora, así que no se enviarán más correos sobre él hasta la próxima hora. Todas las respuestas están en la app.', why: 'Recibes esto porque este formulario te avisa de nuevas respuestas y tienes activados los avisos por correo.' },
    fr: { subject: 'Nouvelle réponse : {{title}}', body: 'Quelqu’un a rempli « {{title}} ». Les réponses sont dans l’application, pas dans cet e-mail.', open: 'Ouvrir le formulaire : {{url}}', last: 'Ce formulaire a reçu plus de {{max}} réponses au cours de la dernière heure ; aucun autre e-mail ne sera envoyé pour lui avant l’heure suivante. Toutes les réponses sont dans l’application.', why: 'Vous recevez ceci parce que ce formulaire vous prévient des nouvelles réponses et que vos notifications par e-mail sont activées.' },
    'pt-BR': { subject: 'Nova resposta: {{title}}', body: 'Alguém preencheu “{{title}}”. As respostas estão no app, não neste e-mail.', open: 'Abrir o formulário: {{url}}', last: 'Este formulário recebeu mais de {{max}} respostas na última hora, então nenhum outro e-mail será enviado sobre ele até a próxima hora. Todas as respostas estão no app.', why: 'Você recebe isto porque este formulário avisa você sobre novas respostas e suas notificações por e-mail estão ativadas.' },
  },
  compose(f, d) {
    return {
      subject: f.subject('subject', { title: d.formTitle }),
      text: [f.text('body', { title: d.formTitle }), '', f.text('open', { url: d.formUrl }), ...(d.last ? ['', f.text('last', { max: String(d.last.max) })] : []), '', f.text('why')].join('\n'),
    };
  },
};

registerTransactionalTemplate(formResponseNoticeTemplate);
