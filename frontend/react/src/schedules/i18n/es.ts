/**
 * `schedules` namespace — user-facing strings for the subject schedule-curation
 * UI (`src/schedules/`). FLAT camelCase keys, one per line (ADR 0065). Plural
 * keys use i18next `_one`/`_other` suffixes (Intl.PluralRules) with `{{count}}`.
 */
export const messages = {
  // Empty / state
  noSchedulesTitle: 'Aún no hay programaciones',
  notRunYet: 'Aún no se ha ejecutado',
  noWorkflow: 'Sin flujo de trabajo',

  // Status chips
  statusActive: 'Activa',
  statusPaused: 'En pausa',

  // Row meta
  runsCadence: 'Se ejecuta {{cadence}}',
  runsCadenceWithTz: 'Se ejecuta {{cadence}} · {{timezone}}',
  lastRun: 'Última ejecución {{when}}',
  nextRun: 'Próxima ejecución {{when}}',
  viewRun: 'ver ejecución',

  // Cadence preset labels (mirrors CADENCE_PRESETS by key)
  cadenceHourly: 'Cada hora',
  cadenceDaily: 'Diaria (9:00)',
  cadenceWeekdays: 'Días laborables (9:00)',
  cadenceWeekly: 'Semanal (lun 9:00)',
  // A stored cron that is not a preset, in words (#7812). Lower case: it follows
  // "Runs …" and sits inside "Keep current (…)".
  cadenceDailyAt: 'todos los días a las {{time}}',
  cadenceWeekdaysAt: 'los días laborables a las {{time}}',
  cadenceWeeklyAt: 'cada {{day}} a las {{time}}',

  // Row actions
  pause: 'Pausar',
  resume: 'Reanudar',
  runNow: 'Ejecutar ahora',
  keepCadence: 'Mantener la actual ({{cadence}})',
  saveChanges: 'Guardar cambios',

  // Form fields / selects
  workflowLabel: 'Flujo de trabajo',
  cadenceLabel: 'Cadencia',
  assignWorkflowFirst: 'Asigne primero un flujo de trabajo',

  // Create form
  createHeading: 'Crear una programación',
  createButton: 'Crear programación',

  // Confirms
  deleteConfirm: '¿Eliminar la programación «{{label}}»? Esto no se puede deshacer.',

  // Run-now notices
  firedWithRunLink: 'Disparada.',
  runNowSkipped: 'No se ejecutó: {{reason}}.',
  firedNoWorkflow: 'Disparada (sin flujo de trabajo asociado).',

  // ADR 0313 D3 — chips de programación silenciosa
  wontFire: 'No se activará: la cadencia no se pudo interpretar',
  cadenceExhausted: 'No volverá a activarse: ninguna hora futura coincide con esta cadencia',
  oneShotDone: 'Completada (única vez)',
  // ADR 0815 D4 — a job paused because the member it ran as left the workspace
  pausedOwnerLeft: 'En pausa: la persona en cuyo nombre se ejecutaba se fue',
  statusPlanLapsed: 'En pausa: el plan venció',
  planLapsedHint: 'Tu plan ya no incluye esta función, así que estas ejecuciones se omiten. Se reanuda sola cuando la función vuelva a tu plan.',
  planLapsedLink: 'Ver planes',
  pausedReownNeeded: 'Esta programación se pausó porque la persona en cuyo nombre se ejecutaba dejó el espacio de trabajo. Reanúdela desde aquí; pasará a ejecutarse como usted.',
  pausedRecreate: 'Esta programación se pausó porque la persona en cuyo nombre se ejecutaba dejó el espacio de trabajo. Vuelva a crearla desde su función; así se ejecutará como usted.',
  resumeReownTitle: '¿Reanudar y convertirse en propietario?',
  resumeReownBody: 'La persona en cuyo nombre se ejecutaba esta programación fue quitada del espacio de trabajo. Si la reanuda, a partir de ahora se ejecutará como usted.',
  resumeReownConfirm: 'Reanudar como yo',
  pausedOwnerLeftRunNow: 'Reanúdela primero: la persona en cuyo nombre se ejecutaba dejó el espacio de trabajo',
} as const;
