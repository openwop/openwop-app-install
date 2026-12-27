/**
 * ADR 1277 (FUN-05) — the starter copy of each funnel template's steps, in each
 * language the app ships. Content, not UI strings: it becomes the text of the draft
 * pages a template creates, in the language the person chose, and they edit it from
 * there. Square brackets mark what to replace. The step order matches
 * `templates.ts` `TEMPLATE_STEPS` (a test pins the counts).
 */
export const TEMPLATE_LOCALES = ['en', 'es', 'fr', 'pt-BR'] as const;
export type TemplateLocale = (typeof TEMPLATE_LOCALES)[number];

export interface StepCopy {
  /** The step's name in the funnel editor and the page title. */
  name: string;
  headline: string;
  subheadline?: string;
  pointsHeading?: string;
  points?: readonly string[];
  /** Above the form on an opt-in step. */
  formHeading?: string;
}

type TemplateCopy = Record<'lead-magnet' | 'webinar' | 'launch' | 'consultation' | 'tripwire' | 'b2b-demo' | 'account-campaign', readonly StepCopy[]>;

const en: TemplateCopy = {
  'lead-magnet': [
    { name: 'Opt-in', headline: 'Get [the free guide] and [the result it brings]', subheadline: '[One sentence on who it is for and what they will be able to do after reading it.]', pointsHeading: 'Inside you will find', points: ['[The first thing they learn]', '[The second thing they learn]', '[The quick win they can use today]'], formHeading: 'Where should we send it?' },
    { name: 'Thank you', headline: 'It is on its way', subheadline: 'Check your inbox for [the guide]. If it has not arrived in a few minutes, look in your spam folder.', pointsHeading: 'While you wait', points: ['[A next step, such as a short video or article]', '[An invitation to follow or reply]'] },
  ],
  webinar: [
    { name: 'Registration', headline: 'Free live session: [the webinar title]', subheadline: '[Date and time, with the time zone] · [length]', pointsHeading: 'In this session you will learn', points: ['[The first takeaway]', '[The second takeaway]', '[The third takeaway]'] },
    { name: 'Confirmation', headline: 'You are registered', subheadline: 'We have sent the link to join to your email. Add the session to your calendar so you do not miss it.', pointsHeading: 'Before the session', points: ['[What to prepare or think about]', '[Who else might want to join]'] },
  ],
  launch: [
    { name: 'Waitlist', headline: '[The product] is coming on [the date]', subheadline: 'Join the list to hear first and get [the early offer].', pointsHeading: 'Why join now', points: ['[The early-access benefit]', '[The launch price or bonus]', '[A behind-the-scenes look]'], formHeading: 'Join the waitlist' },
    { name: 'Sales page', headline: '[The product]: [the outcome it delivers]', subheadline: '[Who it is for, and the problem it ends.]', pointsHeading: 'What you get', points: ['[The main deliverable]', '[The second deliverable]', '[The guarantee]'] },
    { name: 'Checkout', headline: 'Complete your order', subheadline: '[A short reminder of what they get and of the guarantee.]' },
    { name: 'Thank you', headline: 'Welcome aboard', subheadline: 'Your order is confirmed and a receipt is on its way to your inbox.', pointsHeading: 'What happens next', points: ['[How and when they get access]', '[Where to ask for help]'] },
  ],
  consultation: [
    { name: 'Landing', headline: '[The outcome] with a free [length] consultation', subheadline: '[Who you help, and how a call with you moves them forward.]', pointsHeading: 'On the call we will', points: ['[Look at where they are now]', '[Find the biggest obstacle]', '[Agree on a clear next step]'] },
    { name: 'Application', headline: 'Tell us a little about you', subheadline: 'A few questions so the call is useful from the first minute. It takes about two minutes.' },
    { name: 'Thank you', headline: 'Thanks, we have your answers', subheadline: '[When and how you will get back to them to book the call.]', pointsHeading: 'Meanwhile', points: ['[Something useful to read or watch]', '[What to prepare for the call]'] },
  ],
  tripwire: [
    { name: 'Sales page', headline: '[The low-priced offer] for just [the price]', subheadline: '[The quick result it brings, and why it is priced this low.]', pointsHeading: 'You get', points: ['[The first item]', '[The second item]', '[The guarantee]'] },
    { name: 'Checkout', headline: 'Complete your order', subheadline: '[A short reminder of what they get.]' },
    { name: 'Upsell', headline: 'Wait: add [the upgrade] to your order', subheadline: '[Why the upgrade makes the first purchase work better, in one sentence.]', pointsHeading: 'The upgrade adds', points: ['[The first addition]', '[The second addition]'] },
    { name: 'Downsell', headline: 'Not ready for that? Try [the lighter option]', subheadline: '[A smaller step at a lower price.]', points: ['[What it includes]', '[Why it still helps]'] },
    { name: 'Thank you', headline: 'Thank you for your order', subheadline: 'Your receipt and access details are on their way to your inbox.', pointsHeading: 'Get started', points: ['[The first thing to do]', '[Where to get help]'] },
  ],
  'b2b-demo': [
    { name: 'Landing', headline: 'See how [the product] helps [the team] [achieve the outcome]', subheadline: '[The business problem and the result teams like theirs get.]', pointsHeading: 'In a [length] demo we will show', points: ['[The capability that matters most to them]', '[How it fits their current tools]', '[The result a similar customer got]'] },
    { name: 'Demo request', headline: 'Request your demo', subheadline: 'Tell us about your team so we can tailor the demo. We reply within [one working day].' },
    { name: 'Thank you', headline: 'Thanks, we will be in touch', subheadline: '[Who will contact them and when, to schedule the demo.]', pointsHeading: 'Before we meet', points: ['[A case study to read]', '[What to have ready for the demo]'] },
  ],
  'account-campaign': [
    { name: 'Account page', headline: '[The account name]: [the outcome] for [their team]', subheadline: '[Why you are reaching out to them specifically, in one sentence.]', pointsHeading: 'What we have prepared for you', points: ['[An insight about their business]', '[How you would help]', '[Proof from a company like theirs]'] },
    { name: 'Opt-in', headline: 'Get [the tailored resource] for [the account name]', subheadline: '[What the resource covers and why it is worth their time.]', formHeading: 'Where should we send it?' },
    { name: 'Thank you', headline: 'Thank you', subheadline: '[What happens next, and who from your team will follow up.]', points: ['[A link to book time directly]', '[A relevant case study]'] },
  ],
};

const es: TemplateCopy = {
  'lead-magnet': [
    { name: 'Suscripción', headline: 'Consigue [la guía gratuita] y [el resultado que aporta]', subheadline: '[Una frase sobre para quién es y qué podrá hacer después de leerla.]', pointsHeading: 'Dentro encontrarás', points: ['[Lo primero que aprenderá]', '[Lo segundo que aprenderá]', '[La victoria rápida que puede aplicar hoy]'], formHeading: '¿A dónde te la enviamos?' },
    { name: 'Gracias', headline: 'Ya va de camino', subheadline: 'Revisa tu bandeja de entrada para encontrar [la guía]. Si no ha llegado en unos minutos, mira en la carpeta de spam.', pointsHeading: 'Mientras esperas', points: ['[Un siguiente paso, como un vídeo o un artículo breve]', '[Una invitación a seguir o responder]'] },
  ],
  webinar: [
    { name: 'Registro', headline: 'Sesión en directo gratuita: [el título del webinar]', subheadline: '[Fecha y hora, con la zona horaria] · [duración]', pointsHeading: 'En esta sesión aprenderás', points: ['[La primera idea clave]', '[La segunda idea clave]', '[La tercera idea clave]'] },
    { name: 'Confirmación', headline: 'Ya estás registrado', subheadline: 'Te hemos enviado el enlace para unirte por correo. Añade la sesión a tu calendario para no perdértela.', pointsHeading: 'Antes de la sesión', points: ['[Qué preparar o en qué pensar]', '[Quién más podría querer unirse]'] },
  ],
  launch: [
    { name: 'Lista de espera', headline: '[El producto] llega el [la fecha]', subheadline: 'Únete a la lista para enterarte antes que nadie y conseguir [la oferta anticipada].', pointsHeading: 'Por qué unirte ahora', points: ['[La ventaja del acceso anticipado]', '[El precio o regalo de lanzamiento]', '[Un vistazo entre bastidores]'], formHeading: 'Únete a la lista de espera' },
    { name: 'Página de venta', headline: '[El producto]: [el resultado que ofrece]', subheadline: '[Para quién es y qué problema resuelve.]', pointsHeading: 'Qué recibes', points: ['[El entregable principal]', '[El segundo entregable]', '[La garantía]'] },
    { name: 'Pago', headline: 'Completa tu pedido', subheadline: '[Un breve recordatorio de lo que recibe y de la garantía.]' },
    { name: 'Gracias', headline: 'Bienvenido', subheadline: 'Tu pedido está confirmado y el recibo va de camino a tu bandeja de entrada.', pointsHeading: 'Qué pasa ahora', points: ['[Cómo y cuándo obtiene acceso]', '[Dónde pedir ayuda]'] },
  ],
  consultation: [
    { name: 'Página de inicio', headline: '[El resultado] con una consulta gratuita de [duración]', subheadline: '[A quién ayudas y cómo una llamada contigo le hace avanzar.]', pointsHeading: 'En la llamada vamos a', points: ['[Ver dónde está ahora]', '[Encontrar el mayor obstáculo]', '[Acordar un siguiente paso claro]'] },
    { name: 'Solicitud', headline: 'Cuéntanos un poco sobre ti', subheadline: 'Unas pocas preguntas para que la llamada sea útil desde el primer minuto. Lleva unos dos minutos.' },
    { name: 'Gracias', headline: 'Gracias, ya tenemos tus respuestas', subheadline: '[Cuándo y cómo te pondrás en contacto para reservar la llamada.]', pointsHeading: 'Mientras tanto', points: ['[Algo útil para leer o ver]', '[Qué preparar para la llamada]'] },
  ],
  tripwire: [
    { name: 'Página de venta', headline: '[La oferta de bajo precio] por solo [el precio]', subheadline: '[El resultado rápido que aporta y por qué tiene un precio tan bajo.]', pointsHeading: 'Recibes', points: ['[El primer elemento]', '[El segundo elemento]', '[La garantía]'] },
    { name: 'Pago', headline: 'Completa tu pedido', subheadline: '[Un breve recordatorio de lo que recibe.]' },
    { name: 'Venta adicional', headline: 'Espera: añade [la mejora] a tu pedido', subheadline: '[Por qué la mejora hace que la primera compra funcione mejor, en una frase.]', pointsHeading: 'La mejora añade', points: ['[El primer añadido]', '[El segundo añadido]'] },
    { name: 'Alternativa', headline: '¿Aún no? Prueba [la opción más ligera]', subheadline: '[Un paso más pequeño a un precio menor.]', points: ['[Qué incluye]', '[Por qué sigue siendo útil]'] },
    { name: 'Gracias', headline: 'Gracias por tu pedido', subheadline: 'Tu recibo y los datos de acceso van de camino a tu bandeja de entrada.', pointsHeading: 'Para empezar', points: ['[Lo primero que debe hacer]', '[Dónde pedir ayuda]'] },
  ],
  'b2b-demo': [
    { name: 'Página de inicio', headline: 'Descubre cómo [el producto] ayuda a [el equipo] a [lograr el resultado]', subheadline: '[El problema de negocio y el resultado que obtienen equipos como el suyo.]', pointsHeading: 'En una demo de [duración] te mostraremos', points: ['[La capacidad que más le importa]', '[Cómo encaja con sus herramientas actuales]', '[El resultado que obtuvo un cliente parecido]'] },
    { name: 'Solicitud de demo', headline: 'Solicita tu demo', subheadline: 'Cuéntanos sobre tu equipo para adaptar la demo. Respondemos en [un día laborable].' },
    { name: 'Gracias', headline: 'Gracias, te contactaremos pronto', subheadline: '[Quién le contactará y cuándo, para programar la demo.]', pointsHeading: 'Antes de vernos', points: ['[Un caso de éxito para leer]', '[Qué tener preparado para la demo]'] },
  ],
  'account-campaign': [
    { name: 'Página de la cuenta', headline: '[El nombre de la cuenta]: [el resultado] para [su equipo]', subheadline: '[Por qué te diriges a ellos en concreto, en una frase.]', pointsHeading: 'Lo que hemos preparado para ti', points: ['[Una observación sobre su negocio]', '[Cómo le ayudarías]', '[Una prueba de una empresa como la suya]'] },
    { name: 'Suscripción', headline: 'Consigue [el recurso a medida] para [el nombre de la cuenta]', subheadline: '[Qué cubre el recurso y por qué merece su tiempo.]', formHeading: '¿A dónde te lo enviamos?' },
    { name: 'Gracias', headline: 'Gracias', subheadline: '[Qué pasa ahora y quién de tu equipo hará el seguimiento.]', points: ['[Un enlace para reservar una reunión directamente]', '[Un caso de éxito relevante]'] },
  ],
};

const fr: TemplateCopy = {
  'lead-magnet': [
    { name: 'Inscription', headline: 'Recevez [le guide gratuit] et [le résultat qu’il apporte]', subheadline: '[Une phrase sur le public visé et ce qu’il saura faire après la lecture.]', pointsHeading: 'À l’intérieur, vous trouverez', points: ['[La première chose apprise]', '[La deuxième chose apprise]', '[Le gain rapide à appliquer dès aujourd’hui]'], formHeading: 'Où devons-nous l’envoyer ?' },
    { name: 'Merci', headline: 'Il arrive', subheadline: 'Consultez votre boîte de réception pour trouver [le guide]. S’il n’est pas arrivé d’ici quelques minutes, regardez dans vos indésirables.', pointsHeading: 'En attendant', points: ['[Une étape suivante, comme une courte vidéo ou un article]', '[Une invitation à suivre ou à répondre]'] },
  ],
  webinar: [
    { name: 'Inscription', headline: 'Session en direct gratuite : [le titre du webinaire]', subheadline: '[Date et heure, avec le fuseau horaire] · [durée]', pointsHeading: 'Pendant cette session, vous apprendrez', points: ['[Le premier enseignement]', '[Le deuxième enseignement]', '[Le troisième enseignement]'] },
    { name: 'Confirmation', headline: 'Vous êtes inscrit', subheadline: 'Nous vous avons envoyé le lien pour rejoindre la session par e-mail. Ajoutez-la à votre agenda pour ne pas la manquer.', pointsHeading: 'Avant la session', points: ['[Ce qu’il faut préparer ou garder en tête]', '[Qui d’autre pourrait vouloir participer]'] },
  ],
  launch: [
    { name: 'Liste d’attente', headline: '[Le produit] arrive le [la date]', subheadline: 'Rejoignez la liste pour être informé en premier et profiter de [l’offre de lancement].', pointsHeading: 'Pourquoi s’inscrire maintenant', points: ['[L’avantage de l’accès anticipé]', '[Le prix ou le bonus de lancement]', '[Un aperçu des coulisses]'], formHeading: 'Rejoindre la liste d’attente' },
    { name: 'Page de vente', headline: '[Le produit] : [le résultat qu’il apporte]', subheadline: '[À qui il s’adresse et le problème qu’il règle.]', pointsHeading: 'Ce que vous obtenez', points: ['[Le livrable principal]', '[Le deuxième livrable]', '[La garantie]'] },
    { name: 'Paiement', headline: 'Finalisez votre commande', subheadline: '[Un bref rappel de ce qui est inclus et de la garantie.]' },
    { name: 'Merci', headline: 'Bienvenue', subheadline: 'Votre commande est confirmée et un reçu arrive dans votre boîte de réception.', pointsHeading: 'La suite', points: ['[Comment et quand l’accès est donné]', '[Où demander de l’aide]'] },
  ],
  consultation: [
    { name: 'Page d’accueil', headline: '[Le résultat] grâce à une consultation gratuite de [durée]', subheadline: '[Qui vous aidez, et comment un appel avec vous les fait avancer.]', pointsHeading: 'Pendant l’appel, nous allons', points: ['[Faire le point sur la situation actuelle]', '[Identifier le principal obstacle]', '[Convenir d’une prochaine étape claire]'] },
    { name: 'Candidature', headline: 'Parlez-nous un peu de vous', subheadline: 'Quelques questions pour que l’appel soit utile dès la première minute. Comptez environ deux minutes.' },
    { name: 'Merci', headline: 'Merci, nous avons bien reçu vos réponses', subheadline: '[Quand et comment vous les recontacterez pour réserver l’appel.]', pointsHeading: 'En attendant', points: ['[Une ressource utile à lire ou à regarder]', '[Ce qu’il faut préparer pour l’appel]'] },
  ],
  tripwire: [
    { name: 'Page de vente', headline: '[L’offre à petit prix] pour seulement [le prix]', subheadline: '[Le résultat rapide qu’elle apporte et pourquoi son prix est si bas.]', pointsHeading: 'Vous recevez', points: ['[Le premier élément]', '[Le deuxième élément]', '[La garantie]'] },
    { name: 'Paiement', headline: 'Finalisez votre commande', subheadline: '[Un bref rappel de ce qui est inclus.]' },
    { name: 'Offre complémentaire', headline: 'Attendez : ajoutez [la version supérieure] à votre commande', subheadline: '[Pourquoi cette version rend le premier achat plus efficace, en une phrase.]', pointsHeading: 'Elle ajoute', points: ['[Le premier ajout]', '[Le deuxième ajout]'] },
    { name: 'Offre alternative', headline: 'Pas encore prêt ? Essayez [l’option plus légère]', subheadline: '[Une étape plus petite à un prix plus bas.]', points: ['[Ce qu’elle comprend]', '[Pourquoi elle reste utile]'] },
    { name: 'Merci', headline: 'Merci pour votre commande', subheadline: 'Votre reçu et vos accès arrivent dans votre boîte de réception.', pointsHeading: 'Pour commencer', points: ['[La première chose à faire]', '[Où demander de l’aide]'] },
  ],
  'b2b-demo': [
    { name: 'Page d’accueil', headline: 'Découvrez comment [le produit] aide [l’équipe] à [atteindre le résultat]', subheadline: '[Le problème métier et le résultat obtenu par des équipes comme la leur.]', pointsHeading: 'Lors d’une démo de [durée], nous vous montrerons', points: ['[La fonctionnalité qui compte le plus pour eux]', '[Comment elle s’intègre à leurs outils]', '[Le résultat d’un client comparable]'] },
    { name: 'Demande de démo', headline: 'Demandez votre démo', subheadline: 'Parlez-nous de votre équipe pour que nous adaptions la démo. Nous répondons sous [un jour ouvré].' },
    { name: 'Merci', headline: 'Merci, nous revenons vers vous', subheadline: '[Qui les contactera et quand, pour planifier la démo.]', pointsHeading: 'Avant notre rendez-vous', points: ['[Une étude de cas à lire]', '[Ce qu’il faut préparer pour la démo]'] },
  ],
  'account-campaign': [
    { name: 'Page du compte', headline: '[Le nom du compte] : [le résultat] pour [leur équipe]', subheadline: '[Pourquoi vous vous adressez à eux en particulier, en une phrase.]', pointsHeading: 'Ce que nous avons préparé pour vous', points: ['[Une observation sur leur activité]', '[Comment vous les aideriez]', '[Une preuve venant d’une entreprise comparable]'] },
    { name: 'Inscription', headline: 'Recevez [la ressource sur mesure] pour [le nom du compte]', subheadline: '[Ce que couvre la ressource et pourquoi elle vaut leur temps.]', formHeading: 'Où devons-nous l’envoyer ?' },
    { name: 'Merci', headline: 'Merci', subheadline: '[La suite, et qui dans votre équipe assurera le suivi.]', points: ['[Un lien pour réserver un créneau directement]', '[Une étude de cas pertinente]'] },
  ],
};

const ptBR: TemplateCopy = {
  'lead-magnet': [
    { name: 'Inscrição', headline: 'Receba [o guia gratuito] e [o resultado que ele traz]', subheadline: '[Uma frase sobre para quem é e o que a pessoa vai conseguir fazer depois de ler.]', pointsHeading: 'Lá dentro você vai encontrar', points: ['[A primeira coisa que vai aprender]', '[A segunda coisa que vai aprender]', '[O ganho rápido para usar hoje]'], formHeading: 'Para onde enviamos?' },
    { name: 'Obrigado', headline: 'Já está a caminho', subheadline: 'Confira sua caixa de entrada para encontrar [o guia]. Se não chegar em alguns minutos, veja a pasta de spam.', pointsHeading: 'Enquanto isso', points: ['[Um próximo passo, como um vídeo ou artigo curto]', '[Um convite para seguir ou responder]'] },
  ],
  webinar: [
    { name: 'Inscrição', headline: 'Sessão ao vivo gratuita: [o título do webinar]', subheadline: '[Data e hora, com o fuso horário] · [duração]', pointsHeading: 'Nesta sessão você vai aprender', points: ['[O primeiro aprendizado]', '[O segundo aprendizado]', '[O terceiro aprendizado]'] },
    { name: 'Confirmação', headline: 'Sua inscrição está feita', subheadline: 'Enviamos o link para participar por e-mail. Adicione a sessão à sua agenda para não perder.', pointsHeading: 'Antes da sessão', points: ['[O que preparar ou pensar]', '[Quem mais pode querer participar]'] },
  ],
  launch: [
    { name: 'Lista de espera', headline: '[O produto] chega em [a data]', subheadline: 'Entre na lista para saber primeiro e garantir [a oferta antecipada].', pointsHeading: 'Por que entrar agora', points: ['[O benefício do acesso antecipado]', '[O preço ou bônus de lançamento]', '[Uma espiada nos bastidores]'], formHeading: 'Entre na lista de espera' },
    { name: 'Página de vendas', headline: '[O produto]: [o resultado que ele entrega]', subheadline: '[Para quem é e qual problema resolve.]', pointsHeading: 'O que você recebe', points: ['[A entrega principal]', '[A segunda entrega]', '[A garantia]'] },
    { name: 'Pagamento', headline: 'Finalize seu pedido', subheadline: '[Um lembrete rápido do que está incluído e da garantia.]' },
    { name: 'Obrigado', headline: 'Boas-vindas', subheadline: 'Seu pedido está confirmado e o recibo está a caminho da sua caixa de entrada.', pointsHeading: 'O que acontece agora', points: ['[Como e quando a pessoa recebe acesso]', '[Onde pedir ajuda]'] },
  ],
  consultation: [
    { name: 'Página inicial', headline: '[O resultado] com uma consultoria gratuita de [duração]', subheadline: '[Quem você ajuda e como uma conversa com você faz a pessoa avançar.]', pointsHeading: 'Na conversa vamos', points: ['[Ver onde a pessoa está hoje]', '[Encontrar o maior obstáculo]', '[Combinar um próximo passo claro]'] },
    { name: 'Candidatura', headline: 'Conte um pouco sobre você', subheadline: 'Algumas perguntas para que a conversa seja útil desde o primeiro minuto. Leva cerca de dois minutos.' },
    { name: 'Obrigado', headline: 'Obrigado, recebemos suas respostas', subheadline: '[Quando e como você vai entrar em contato para agendar a conversa.]', pointsHeading: 'Enquanto isso', points: ['[Algo útil para ler ou assistir]', '[O que preparar para a conversa]'] },
  ],
  tripwire: [
    { name: 'Página de vendas', headline: '[A oferta de baixo valor] por apenas [o preço]', subheadline: '[O resultado rápido que ela traz e por que o preço é tão baixo.]', pointsHeading: 'Você recebe', points: ['[O primeiro item]', '[O segundo item]', '[A garantia]'] },
    { name: 'Pagamento', headline: 'Finalize seu pedido', subheadline: '[Um lembrete rápido do que está incluído.]' },
    { name: 'Oferta adicional', headline: 'Espere: adicione [o upgrade] ao seu pedido', subheadline: '[Por que o upgrade faz a primeira compra render mais, em uma frase.]', pointsHeading: 'O upgrade adiciona', points: ['[O primeiro adicional]', '[O segundo adicional]'] },
    { name: 'Oferta alternativa', headline: 'Ainda não? Experimente [a opção mais leve]', subheadline: '[Um passo menor por um preço menor.]', points: ['[O que inclui]', '[Por que ainda ajuda]'] },
    { name: 'Obrigado', headline: 'Obrigado pelo seu pedido', subheadline: 'Seu recibo e os dados de acesso estão a caminho da sua caixa de entrada.', pointsHeading: 'Para começar', points: ['[A primeira coisa a fazer]', '[Onde pedir ajuda]'] },
  ],
  'b2b-demo': [
    { name: 'Página inicial', headline: 'Veja como [o produto] ajuda [a equipe] a [alcançar o resultado]', subheadline: '[O problema do negócio e o resultado que equipes como a deles alcançam.]', pointsHeading: 'Em uma demonstração de [duração] vamos mostrar', points: ['[O recurso que mais importa para eles]', '[Como ele se encaixa nas ferramentas atuais]', '[O resultado de um cliente parecido]'] },
    { name: 'Pedido de demonstração', headline: 'Peça sua demonstração', subheadline: 'Conte sobre sua equipe para adaptarmos a demonstração. Respondemos em [um dia útil].' },
    { name: 'Obrigado', headline: 'Obrigado, entraremos em contato', subheadline: '[Quem vai entrar em contato e quando, para agendar a demonstração.]', pointsHeading: 'Antes de conversarmos', points: ['[Um estudo de caso para ler]', '[O que ter pronto para a demonstração]'] },
  ],
  'account-campaign': [
    { name: 'Página da conta', headline: '[O nome da conta]: [o resultado] para [a equipe deles]', subheadline: '[Por que você está falando especificamente com eles, em uma frase.]', pointsHeading: 'O que preparamos para vocês', points: ['[Uma observação sobre o negócio deles]', '[Como você ajudaria]', '[Uma prova de uma empresa parecida]'] },
    { name: 'Inscrição', headline: 'Receba [o material personalizado] para [o nome da conta]', subheadline: '[O que o material cobre e por que vale o tempo deles.]', formHeading: 'Para onde enviamos?' },
    { name: 'Obrigado', headline: 'Obrigado', subheadline: '[O que acontece agora e quem da sua equipe fará o acompanhamento.]', points: ['[Um link para agendar diretamente]', '[Um estudo de caso relevante]'] },
  ],
};

export const TEMPLATE_COPY: Record<TemplateLocale, TemplateCopy> = { en, es, fr, 'pt-BR': ptBR };
