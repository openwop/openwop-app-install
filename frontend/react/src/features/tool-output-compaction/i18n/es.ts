/**
 * `tool-output-compaction` namespace (ADR 0999 D7) — the per-agent lossy opt-in on the
 * agent workspace's Instructions tab (TOCU-2). Moved out of `agents` with the panel in
 * core-shrink Wave 1 (ADR 1241), so a distribution without the feature ships none of it.
 */
export const messages = {
  compactionTitle: "Compactación de resultados de herramientas",
  compactionDesc: "Cómo se acortan los resultados de las herramientas antes de que este agente los lea. De forma predeterminada solo se eliminan los espacios y se conservan todos los valores.",
  compactionChipLossless: "Sin pérdida",
  compactionChipLossy: "Con pérdida",
  compactionLossyLabel: "Permitir que este agente lea listas acortadas (con pérdida)",
  compactionLossyWarning: "El modo con pérdida elimina información. Las listas largas de registros conservan solo sus primeras y últimas filas, con un marcador que indica cuántas se eliminaron, y los campos vacíos se quitan y se nombran. Las listas de valores simples (ids, etiquetas) y las lecturas de esquemas o catálogos nunca se acortan. Úsalo solo con agentes que resumen, no con agentes que editan lo que leen.",
  compactionHead: "Filas conservadas al inicio",
  compactionTail: "Filas conservadas al final",
  compactionCountInvalid: "Introduce un número entero, 0 o mayor.",
  compactionScopeNote: "Se aplica a las nuevas ejecuciones que inicie este agente. Una ejecución en curso mantiene el ajuste con el que empezó, y una ejecución dentro de otra sigue a la ejecución que la inició.",
  compactionSave: "Guardar compactación",
  compactionSaving: "Guardando…",
  compactionLoading: "Cargando el ajuste de compactación…",
  compactionLoadFailed: "No se pudo cargar el ajuste de compactación.",
  compactionCountHelp: "Déjalo en blanco para usar {{n}}.",
  compactionSaved: "Ajuste de compactación guardado. Se aplica a la próxima ejecución que inicie este agente.",
} as const;
