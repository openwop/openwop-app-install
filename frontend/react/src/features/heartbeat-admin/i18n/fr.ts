/**
 * `heartbeat-admin` namespace — the Heartbeat settings page (ADR 0318), the superadmin control over the autonomous work loop.
 * Moved out of `settings` with the page in core-shrink W1b (ADR 1241), so a
 * distribution without the `operator-console` grouping ships none of it.
 */
export const messages = {
  hbLoadFailedTitle: 'Impossible de charger les réglages du heartbeat',
  hbRetry: 'Réessayer',
  hbLoadFailedBody: "Il s'agit d'une lecture en échec, pas d'une configuration : le formulaire est masqué afin qu'une cadence enregistrée ne soit pas écrasée par des valeurs par défaut.",
  hbEyebrow: 'Administration',
  hbTitle: 'Battement',
  hbLede: 'La boucle de travail autonome vérifie le tableau de chaque agent à une cadence donnée et propose du travail à approuver. Activez-la à l’échelle de l’hôte, définissez sa durée d’exécution et ajustez la cadence et le budget d’exécutions — sans redéploiement.',
  hbStatusLabel: 'Boucle de travail autonome',
  hbStatusHelp: 'Désactivé est un arrêt total : aucun agent n’exécute de vérifications autonomes. Activé applique la cadence ci-dessous à chaque agent (la cadence propre de l’agent l’emporte). N’exécute jamais automatiquement : le travail est toujours proposé pour approbation.',
  hbStatusOn: 'Activé',
  hbStatusOff: 'Désactivé',
  hbCadenceLabel: 'Cadence de vérification',
  hbCadenceHelp: 'À quelle fréquence un agent sans cadence propre est vérifié pendant que la boucle est active.',
  hbCadenceOption: 'Toutes les {{count}} min',
  hbDurationLabel: 'Exécuter pendant',
  hbDurationHelp: 'Désactive automatiquement la boucle après ce délai — une limite de sécurité pour qu’elle ne s’exécute jamais sans surveillance indéfiniment.',
  hbDurationKeep: 'Conserver la fenêtre actuelle',
  hbDurationIndef: 'Jusqu’à ce que je la désactive',
  hbDurationHours: '{{count}} h',
  hbBudgetLabel: 'Budget d’exécutions',
  hbBudgetHelp: 'Nombre maximal d’exécutions autonomes par espace de travail et par heure. Vide utilise la valeur par défaut du déploiement ; 0 signifie illimité.',
  hbBudgetPlaceholder: 'Valeur par défaut',
  hbBudgetInvalid: 'Le budget doit être un nombre entier (0 ou plus), ou vide.',
  hbSave: 'Enregistrer',
  hbSaving: 'Enregistrement…',
  hbSaved: 'Réglages du battement enregistrés.',
  hbBannerInherit: 'Aucune surcharge à l’échelle de l’hôte — la boucle suit la valeur par défaut du déploiement. Enregistrez ci-dessous pour la contrôler ici.',
  hbBannerOn: 'Activé — vérification toutes les {{cadence}} min.',
  hbBannerOnWindow: 'Se désactive automatiquement dans {{remaining}}.',
  hbBannerOnIndef: 'En cours jusqu’à désactivation.',
  hbBannerOff: 'Désactivé — aucune vérification autonome.',
  hbBannerAutoDisabled: 'Désactivé automatiquement — la fenêtre d’exécution est écoulée. Réactivez pour reprendre.',
} as const;
