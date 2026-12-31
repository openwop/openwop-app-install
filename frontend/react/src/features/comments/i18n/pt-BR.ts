/**
 * `comments` namespace — user-facing copy for the Comments feature (ADR 0021).
 * Feature-self-contained: every comments string lives here. Generic actions/states
 * are reused from the `common` namespace via `t('common:…')` and NOT duplicated.
 */
export const messages = {
  orgsEmptyClause: 'Os comentários pertencem aos recursos de uma organização',
  orgsFailedClause: 'A lista de recursos nunca chegou a ser solicitada',
  // Page chrome
  eyebrow: 'Workspace',
  title: 'Comentários',
  lede: 'Comentários em thread nas suas páginas de CMS e coleções de KB.',

  // Gating / empty states
  notEnabledTitle: 'Comentários não está habilitado',
  notEnabledBody: 'Peça a um administrador para habilitar o recurso Comentários para este tenant.',
  resourcesFailed: 'Não foi possível carregar os recursos desta organização — a lista pode estar incompleta, não vazia.',
  resourcesFailedOption: 'Falha ao carregar — tentar de novo',
  resourceFromLink: 'Do seu link',
  pickResourceTitle: 'Escolha um recurso',
  pickResourceBody: 'Escolha uma página de CMS ou coleção de KB acima para ver e adicionar comentários.',
  noCommentsTitle: 'Nenhum comentário ainda',
  noCommentsBody: 'Seja o primeiro a deixar uma nota neste recurso.',

  // Resource picker
  resourceTypeLabel: 'Tipo de recurso',
  resourceLabel: 'Recurso',
  orgPickerLabel: 'Organização',
  resourceTypeCmsPage: 'Página de CMS',
  resourceTypeKbCollection: 'Coleção de KB',
  noResourcesCmsPage: 'Nenhuma página de CMS nesta organização',
  noResourcesKbCollection: 'Nenhuma coleção de KB nesta organização',
  resourceTypeChatMessage: 'Mensagem de chat',
  resourceTypeCanvasDocument: 'Documento formatado',
  noResourcesChatMessage: 'Nenhuma mensagem de chat nesta organização',
  noResourcesCanvasDocument: 'Ainda não há documentos.',
  resourceTypeCanvasSlides: 'Apresentação',
  noResourcesCanvasSlides: 'Ainda não há apresentações.',
  resourceTypeMediaAsset: 'Arquivo de mídia',
  noResourcesMediaAsset: 'Ainda não há arquivos de mídia.',
  openSlide: 'Abrir o slide',
  resourceTypeCampaign: 'Campanha',
  noResourcesCampaign: 'Ainda não há campanhas.',
  resourceTypeEmailTemplate: 'Modelo de e-mail',
  noResourcesEmailTemplate: 'Ainda não há modelos de e-mail.',
  resourceTypeFunnel: 'Funil',
  noResourcesFunnel: 'Ainda não há funis.',
  resourceTypeCampaignChannel: 'Canal de campanha',
  noResourcesCampaignChannel: 'Ainda não há canais de campanha.',
  openResource: 'Abrir',
  resourceTypePriorityIdea: 'Ideia priorizada',
  resourceTypeCreativeBrief: 'Briefing criativo',
  noResourcesPriorityIdea: 'Nenhuma ideia priorizada nesta organização',
  noResourcesCreativeBrief: 'Nenhum briefing criativo nesta organização',

  // CMNT-1 — o link direto da notificação
  linkedThreadLabel: 'Thread do seu link',
  backToPicker: 'Ver outros recursos',
  linkedResourceMissing: 'Este recurso não está disponível para você. Ele pode ter sido excluído ou você pode não ter acesso a ele.',
  resourceGoneTitle: 'Este recurso não está disponível',
  unsupportedTypeTitle: 'Tipo de recurso não suportado',
  unsupportedTypeBody: 'Este link cita um tipo de recurso em que este workspace não aceita comentários ({{type}}). Nada foi substituído: o link provavelmente está desatualizado ou digitado errado.',
  browseAllComments: 'Ver comentários',
  // ADR 0021 extension — comentário embutido no chat
  inlineToggle: 'Comentar',
  inlineToggleAria: 'Mostrar comentários desta mensagem',

  // Author label (agent-authored comments)
  authorAgent: 'Agente',

  // Comment status chips
  statusOpen: 'aberto',
  statusResolved: 'resolvido',

  // Composer
  addCommentLabel: 'Adicionar um comentário',
  newCommentAria: 'Novo comentário',
  newCommentPlaceholder: 'Deixe uma nota neste recurso…',
  commentButton: 'Comentar',

  // Row actions
  reply: 'Responder',
  resolve: 'Resolver',
  reopen: 'Reabrir',
  deleteComment: 'Excluir comentário',
  replyAria: 'Responder',
  replyPlaceholder: 'Escreva uma resposta…',

  // CMNT-UX-2 / CMNT-UX-3 — honestidade na falha de leitura + retorno da escrita
  threadFailedBody: 'Não conseguimos ler esta thread, então não podemos dizer o que há nela — ela não está necessariamente vazia. Tente novamente ou recarregue a página.',
  composerBlockedByFailure: 'Os comentários estão pausados até a thread carregar; caso contrário, você pode repetir algo que já foi dito.',
  composerBlockedByReadOnly: 'Você tem acesso somente leitura a este workspace, então pode ler esta thread mas não adicionar nada. Peça a um administrador da organização acesso de edição (workspace:write) para comentar.',
  commentPosted: 'Comentário publicado.',
  replyPosted: 'Resposta publicada.',
  markedResolved: 'Marcado como resolvido.',
  markedReopened: 'Reaberto.',
  commentDeleted: 'Comentário excluído.',

  // CMNT-UX-5 / -8 / -9 — identidade, limite do corpo e recusas de exclusão nomeadas
  directoryNamesFallback: 'Não conseguimos carregar o diretório de membros desta organização, então os autores abaixo aparecem por id em vez de por nome.',
  bodyCounter: '{{used}} / {{max}} caracteres',
  deleteForbidden: 'Você não pode excluir este comentário — apenas o autor ou um administrador da organização pode. Você pode marcá-lo como resolvido.',
  deleteHasForeignReplies: 'Outras pessoas responderam a este comentário, então apenas um administrador da organização pode excluí-lo. Marque como resolvido para encerrar a thread.',

  // Confirms / toasts / errors
  deleteConfirm: 'Excluir este comentário? As respostas dele também são removidas (é necessário um admin da organização se outras pessoas tiverem respondido). Isso não pode ser desfeito.',
  loadFailed: 'Falha ao carregar os comentários.',
  postFailed: 'Falha ao publicar.',
  updateFailed: 'Falha ao atualizar.',
  deleteFailed: 'Falha ao excluir.',
  writeGone: 'Isto não está mais disponível, então nada foi salvo. Pode ter sido excluído ou você pode não ter mais acesso.',
  writeForbidden: 'Você não pode fazer essa alteração — apenas o autor ou um administrador da organização pode.',
  writeForbiddenScope: 'Você tem acesso somente leitura a este workspace, então essa alteração não foi salva. Peça acesso de edição a um administrador da organização.',
  writeInvalid: 'Não foi possível salvar — verifique o texto e tente novamente.',
  // ADR 0881 — menções, edição, metadados de resolução
  mentionButton: 'Mencionar',
  mentionLegend: 'Notificar pessoas desta organização',
  mentionFilter: 'Filtrar pessoas',
  mentionNoMatch: 'Ninguém corresponde.',
  mentionLimit: 'Você pode mencionar até {{max}} pessoas.',
  mentionRemove: 'Remover a menção a {{name}}',
  mentionedLabel: 'Mencionados',
  mentionsNotNotified: 'Não notificados, porque não podem abrir este recurso: {{names}}.',
  edited: '(editado)',
  editAria: 'Editar comentário',
  commentEdited: 'Comentário atualizado.',
  resolvedBy: 'Resolvido por {{name}}',
  resolvedByAt: 'Resolvido por {{name}}, {{when}}',
  mentionShowingSome: 'Mostrando {{shown}} de {{total}} — digite para filtrar.',
  writeMentionInvalid: 'Alguém que você mencionou não faz mais parte desta organização. Confira quem você escolheu e tente novamente.',
  // ADR-1317 D6 — comments pinned to a page section
  pageComments: 'Comentários',
  pageCommentsOpenAria: 'Comentários desta página, {{open}} abertos',
  sectionCommentsAria: 'Comentários sobre {{section}}',
  sectionCommentsOpenAria: 'Comentários sobre {{section}}, {{open}} abertos',
  pageCommentsTitle: 'Comentários desta página',
  commentsShow: 'Mostrar',
  commentsShowAll: 'Todos os comentários',
  commentsShowRemoved: 'Em uma seção removida',
  commentsOptionOpen: '{{name}} ({{open}} abertos)',
  addCommentPage: 'Adicionar um comentário sobre a página inteira',
  addCommentSection: 'Adicionar um comentário sobre {{section}}',
  noCommentsSection: 'Seja a primeira pessoa a comentar esta seção.',
  noCommentsRemoved: 'Não restam comentários em seções removidas.',
  removedSectionNote: 'Estas seções não estão mais na página. Você ainda pode ler, responder e resolver os comentários delas.',
  pinnedTo: 'Sobre {{section}}, versão {{version}}',
  pinnedToRemoved: 'Em uma seção removida, versão {{version}}',
  pinnedToSection: 'Em uma seção da página, versão {{version}}',
  sectionUnsavedTitle: 'Salve a página primeiro',
  sectionUnsavedBody: 'Esta seção é nova e ainda não foi salva. Salve a página e depois comente.',
  writePinInvalid: 'Essa seção não está mais na página, então o comentário não foi salvo. Copie o texto e comente em outra seção ou na página inteira.',
} as const;
