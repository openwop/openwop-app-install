/**
 * `heartbeat-admin` namespace — the Heartbeat settings page (ADR 0318), the superadmin control over the autonomous work loop.
 * Moved out of `settings` with the page in core-shrink W1b (ADR 1241), so a
 * distribution without the `operator-console` grouping ships none of it.
 */
export const messages = {
  hbLoadFailedTitle: 'No se ha podido cargar la configuración de heartbeat',
  hbRetry: 'Reintentar',
  hbLoadFailedBody: 'Es una lectura fallida, no una configuración: el formulario se oculta para que una cadencia guardada no se sobrescriba con valores por defecto.',
  hbEyebrow: 'Administración',
  hbTitle: 'Latido',
  hbLede: 'El bucle de trabajo autónomo revisa el tablero de cada agente con una cadencia y propone trabajo para aprobación. Actívelo en todo el host, defina cuánto tiempo se ejecuta y ajuste la cadencia y el presupuesto de ejecuciones — sin redesplegar.',
  hbStatusLabel: 'Bucle de trabajo autónomo',
  hbStatusHelp: 'Apagado es una parada total: ningún agente ejecuta revisiones autónomas. Encendido aplica la cadencia de abajo a cada agente (la cadencia propia del agente prevalece). Nunca ejecuta automáticamente: el trabajo siempre se propone para aprobación.',
  hbStatusOn: 'Encendido',
  hbStatusOff: 'Apagado',
  hbCadenceLabel: 'Cadencia de revisión',
  hbCadenceHelp: 'Con qué frecuencia se revisa un agente sin cadencia propia mientras el bucle está encendido.',
  hbCadenceOption: 'Cada {{count}} min',
  hbDurationLabel: 'Ejecutar durante',
  hbDurationHelp: 'Apaga el bucle automáticamente después de este tiempo — un límite de seguridad para que nunca se ejecute sin supervisión indefinidamente.',
  hbDurationKeep: 'Mantener la ventana actual',
  hbDurationIndef: 'Hasta que lo apague',
  hbDurationHours: '{{count}} h',
  hbBudgetLabel: 'Presupuesto de ejecuciones',
  hbBudgetHelp: 'Máximo de ejecuciones autónomas por espacio de trabajo por hora. En blanco usa el valor por defecto del despliegue; 0 significa ilimitado.',
  hbBudgetPlaceholder: 'Valor por defecto',
  hbBudgetInvalid: 'El presupuesto debe ser un número entero (0 o más), o estar en blanco.',
  hbSave: 'Guardar ajustes',
  hbSaving: 'Guardando…',
  hbSaved: 'Ajustes de latido guardados.',
  hbBannerInherit: 'Sin anulación a nivel de host — el bucle sigue el valor por defecto del despliegue. Guarde abajo para controlarlo aquí.',
  hbBannerOn: 'Encendido — revisando cada {{cadence}} min.',
  hbBannerOnWindow: 'Se apaga automáticamente en {{remaining}}.',
  hbBannerOnIndef: 'En ejecución hasta que se apague.',
  hbBannerOff: 'Apagado — sin revisiones autónomas.',
  hbBannerAutoDisabled: 'Apagado automáticamente — la ventana de ejecución terminó. Enciéndalo de nuevo para reanudar.',
} as const;
