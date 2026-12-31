/**
 * `comments` namespace — user-facing copy for the Comments feature (ADR 0021).
 * Feature-self-contained: every comments string lives here. Generic actions/states
 * are reused from the `common` namespace via `t('common:…')` and NOT duplicated.
 */
export const messages = {
  orgsEmptyClause: 'Los comentarios pertenecen a los recursos de una organización',
  orgsFailedClause: 'La lista de recursos nunca llegó a solicitarse',
  // Page chrome
  eyebrow: 'Espacio de trabajo',
  title: 'Comentarios',
  lede: 'Comentarios en hilo en sus páginas de CMS y colecciones de la base de conocimiento.',

  // Gating / empty states
  notEnabledTitle: 'Los comentarios no están habilitados',
  notEnabledBody: 'Pida a un administrador que habilite la función de Comentarios para este inquilino.',
  resourcesFailed: 'No se pudieron cargar los recursos de esta organización: la lista puede estar incompleta, no vacía.',
  resourcesFailedOption: 'Error de carga: reintente',
  resourceFromLink: 'Desde su enlace',
  pickResourceTitle: 'Elija un recurso',
  pickResourceBody: 'Elija una página de CMS o una colección de la base de conocimiento arriba para ver y añadir comentarios.',
  noCommentsTitle: 'Aún no hay comentarios',
  noCommentsBody: 'Sea el primero en dejar una nota en este recurso.',

  // Resource picker
  resourceTypeLabel: 'Tipo de recurso',
  resourceLabel: 'Recurso',
  orgPickerLabel: 'Organización',
  resourceTypeCmsPage: 'Página de CMS',
  resourceTypeKbCollection: 'Colección de base de conocimiento',
  noResourcesCmsPage: 'No hay páginas de CMS en esta organización',
  noResourcesKbCollection: 'No hay colecciones de base de conocimiento en esta organización',
  resourceTypeChatMessage: 'Mensaje de chat',
  resourceTypeCanvasDocument: 'Documento enriquecido',
  noResourcesChatMessage: 'No hay mensajes de chat en esta organización',
  noResourcesCanvasDocument: 'Aún no hay documentos.',
  resourceTypeCanvasSlides: 'Presentación',
  noResourcesCanvasSlides: 'Aún no hay presentaciones.',
  resourceTypeMediaAsset: 'Recurso multimedia',
  noResourcesMediaAsset: 'Aún no hay recursos multimedia.',
  openSlide: 'Abrir la diapositiva',
  resourceTypeCampaign: 'Campaña',
  noResourcesCampaign: 'Aún no hay campañas.',
  resourceTypeEmailTemplate: 'Plantilla de correo',
  noResourcesEmailTemplate: 'Aún no hay plantillas de correo.',
  resourceTypeFunnel: 'Embudo',
  noResourcesFunnel: 'Aún no hay embudos.',
  resourceTypeCampaignChannel: 'Canal de campaña',
  noResourcesCampaignChannel: 'Aún no hay canales de campaña.',
  openResource: 'Abrir',
  resourceTypePriorityIdea: 'Idea priorizada',
  resourceTypeCreativeBrief: 'Brief creativo',
  noResourcesPriorityIdea: 'No hay ideas priorizadas en esta organización',
  noResourcesCreativeBrief: 'No hay briefs creativos en esta organización',

  // CMNT-1 — el enlace profundo de la notificación
  linkedThreadLabel: 'Hilo de tu enlace',
  backToPicker: 'Ver otros recursos',
  linkedResourceMissing: 'Este recurso no está disponible para ti. Puede que se haya eliminado o que no tengas acceso a él.',
  resourceGoneTitle: 'Este recurso no está disponible',
  unsupportedTypeTitle: 'Tipo de recurso no admitido',
  unsupportedTypeBody: 'Este enlace nombra un tipo de recurso sobre el que este espacio de trabajo no admite comentarios ({{type}}). No se sustituyó nada: es probable que el enlace esté obsoleto o mal escrito.',
  browseAllComments: 'Ver comentarios',
  // ADR 0021 extension — comentario en línea en el chat
  inlineToggle: 'Comentar',
  inlineToggleAria: 'Mostrar comentarios de este mensaje',

  // Author label (agent-authored comments)
  authorAgent: 'Agente',

  // Comment status chips
  statusOpen: 'abierto',
  statusResolved: 'resuelto',

  // Composer
  addCommentLabel: 'Añadir un comentario',
  newCommentAria: 'Nuevo comentario',
  newCommentPlaceholder: 'Deje una nota en este recurso…',
  commentButton: 'Comentar',

  // Row actions
  reply: 'Responder',
  resolve: 'Resolver',
  reopen: 'Reabrir',
  deleteComment: 'Eliminar comentario',
  replyAria: 'Responder',
  replyPlaceholder: 'Escriba una respuesta…',

  // CMNT-UX-2 / CMNT-UX-3 — honestidad ante fallos de lectura + confirmación de escritura
  threadFailedBody: 'No pudimos leer este hilo, así que no podemos decir qué contiene: no está necesariamente vacío. Reintenta o recarga la página.',
  composerBlockedByFailure: 'Los comentarios están en pausa hasta que se cargue el hilo; de lo contrario podrías repetir algo ya dicho.',
  composerBlockedByReadOnly: 'Tienes acceso de solo lectura a este espacio de trabajo, así que puedes leer este hilo pero no añadir nada. Pide a un administrador de la organización acceso de edición (workspace:write) para comentar.',
  commentPosted: 'Comentario publicado.',
  replyPosted: 'Respuesta publicada.',
  markedResolved: 'Marcado como resuelto.',
  markedReopened: 'Reabierto.',
  commentDeleted: 'Comentario eliminado.',

  // CMNT-UX-5 / -8 / -9 — identidad, límite del cuerpo y rechazos de borrado con nombre
  directoryNamesFallback: 'No pudimos cargar el directorio de miembros de esta organización, así que los autores se muestran por id en lugar de por nombre.',
  bodyCounter: '{{used}} / {{max}} caracteres',
  deleteForbidden: 'No puedes eliminar este comentario: solo su autor o un administrador de la organización puede hacerlo. Puedes marcarlo como resuelto.',
  deleteHasForeignReplies: 'Otras personas han respondido a este comentario, así que solo un administrador de la organización puede eliminarlo. Márcalo como resuelto para cerrar el hilo.',

  // Confirms / toasts / errors
  deleteConfirm: '¿Eliminar este comentario? Sus respuestas también se eliminan (se requiere un administrador de la organización si otras personas han respondido). Esto no se puede deshacer.',
  loadFailed: 'No se pudieron cargar los comentarios.',
  postFailed: 'Error al publicar.',
  updateFailed: 'Error al actualizar.',
  deleteFailed: 'Error al eliminar.',
  writeGone: 'Esto ya no está disponible, así que no se guardó nada. Puede que se haya eliminado o que ya no tengas acceso.',
  writeForbidden: 'No puedes hacer ese cambio: solo su autor o un administrador de la organización puede.',
  writeForbiddenScope: 'Tienes acceso de solo lectura a este espacio de trabajo, así que ese cambio no se guardó. Pide acceso de edición a un administrador de la organización.',
  writeInvalid: 'No se pudo guardar: revisa el texto e inténtalo de nuevo.',
  // ADR 0881 — menciones, edición, metadatos de resolución
  mentionButton: 'Mencionar',
  mentionLegend: 'Notificar a personas de esta organización',
  mentionFilter: 'Filtrar personas',
  mentionNoMatch: 'Nadie coincide.',
  mentionLimit: 'Puede mencionar hasta {{max}} personas.',
  mentionRemove: 'Quitar la mención de {{name}}',
  mentionedLabel: 'Mencionados',
  mentionsNotNotified: 'No se notificó porque no pueden abrir este recurso: {{names}}.',
  edited: '(editado)',
  editAria: 'Editar comentario',
  commentEdited: 'Comentario actualizado.',
  resolvedBy: 'Resuelto por {{name}}',
  resolvedByAt: 'Resuelto por {{name}}, {{when}}',
  mentionShowingSome: 'Mostrando {{shown}} de {{total}}: escriba para acotar.',
  writeMentionInvalid: 'Una persona que mencionó ya no está en esta organización. Revise a quién eligió e inténtelo de nuevo.',
  // ADR-1317 D6 — comments pinned to a page section
  pageComments: 'Comentarios',
  pageCommentsOpenAria: 'Comentarios de esta página, {{open}} abiertos',
  sectionCommentsAria: 'Comentarios sobre {{section}}',
  sectionCommentsOpenAria: 'Comentarios sobre {{section}}, {{open}} abiertos',
  pageCommentsTitle: 'Comentarios de esta página',
  commentsShow: 'Mostrar',
  commentsShowAll: 'Todos los comentarios',
  commentsShowRemoved: 'En una sección eliminada',
  commentsOptionOpen: '{{name}} ({{open}} abiertos)',
  addCommentPage: 'Agregar un comentario sobre toda la página',
  addCommentSection: 'Agregar un comentario sobre {{section}}',
  noCommentsSection: 'Sea la primera persona en comentar esta sección.',
  noCommentsRemoved: 'No quedan comentarios en secciones eliminadas.',
  removedSectionNote: 'Estas secciones ya no están en la página. Aún puede leer, responder y resolver sus comentarios.',
  pinnedTo: 'Sobre {{section}}, versión {{version}}',
  pinnedToRemoved: 'En una sección eliminada, versión {{version}}',
  pinnedToSection: 'En una sección de la página, versión {{version}}',
  sectionUnsavedTitle: 'Guarde la página primero',
  sectionUnsavedBody: 'Esta sección es nueva y aún no se ha guardado. Guarde la página y luego coméntela.',
  writePinInvalid: 'Esa sección ya no está en la página, así que el comentario no se guardó. Copie el texto y comente otra sección o toda la página.',
} as const;
