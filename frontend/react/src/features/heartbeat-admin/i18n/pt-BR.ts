/**
 * `heartbeat-admin` namespace — the Heartbeat settings page (ADR 0318), the superadmin control over the autonomous work loop.
 * Moved out of `settings` with the page in core-shrink W1b (ADR 1241), so a
 * distribution without the `operator-console` grouping ships none of it.
 */
export const messages = {
  hbLoadFailedTitle: 'Não foi possível carregar as configurações de heartbeat',
  hbRetry: 'Tentar novamente',
  hbLoadFailedBody: 'É uma leitura com falha, não uma configuração: o formulário fica oculto para que uma cadência salva não seja sobrescrita com padrões.',
  hbEyebrow: 'Administração',
  hbTitle: 'Batimento',
  hbLede: 'O laço de trabalho autônomo verifica o quadro de cada agente numa cadência e propõe trabalho para aprovação. Ative-o em todo o host, defina por quanto tempo ele roda e ajuste a cadência e o orçamento de execuções — sem reimplantar.',
  hbStatusLabel: 'Laço de trabalho autônomo',
  hbStatusHelp: 'Desligado é uma parada total: nenhum agente executa verificações autônomas. Ligado aplica a cadência abaixo a cada agente (a cadência do próprio agente prevalece). Nunca executa automaticamente: o trabalho é sempre proposto para aprovação.',
  hbStatusOn: 'Ligado',
  hbStatusOff: 'Desligado',
  hbCadenceLabel: 'Cadência de verificação',
  hbCadenceHelp: 'Com que frequência um agente sem cadência própria é verificado enquanto o laço está ligado.',
  hbCadenceOption: 'A cada {{count}} min',
  hbDurationLabel: 'Executar por',
  hbDurationHelp: 'Desliga o laço automaticamente após esse tempo — um limite de segurança para que nunca rode sem supervisão indefinidamente.',
  hbDurationKeep: 'Manter a janela atual',
  hbDurationIndef: 'Até eu desligar',
  hbDurationHours: '{{count}} h',
  hbBudgetLabel: 'Orçamento de execuções',
  hbBudgetHelp: 'Máximo de execuções autônomas por espaço de trabalho por hora. Em branco usa o padrão da implantação; 0 significa ilimitado.',
  hbBudgetPlaceholder: 'Padrão da implantação',
  hbBudgetInvalid: 'O orçamento deve ser um número inteiro (0 ou mais), ou em branco.',
  hbSave: 'Salvar configurações',
  hbSaving: 'Salvando…',
  hbSaved: 'Configurações de batimento salvas.',
  hbBannerInherit: 'Nenhuma substituição no nível do host — o laço segue o padrão da implantação. Salve abaixo para controlá-lo aqui.',
  hbBannerOn: 'Ligado — verificando a cada {{cadence}} min.',
  hbBannerOnWindow: 'Desliga automaticamente em {{remaining}}.',
  hbBannerOnIndef: 'Em execução até ser desligado.',
  hbBannerOff: 'Desligado — sem verificações autônomas.',
  hbBannerAutoDisabled: 'Desligado automaticamente — a janela de execução terminou. Ligue novamente para retomar.',
} as const;
