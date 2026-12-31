/**
 * ADR 1227 P5 (PRV-7) — the CDP business export, in the PAGED form (collected
 * events grow with traffic).
 *
 * In: the event schemas (every version), the consent purpose vocabulary, and the
 * collected events still inside the retention window.
 *
 * Left out:
 *  - the visitor-to-event index, its receipts and its build marker: derived from
 *    the events, and the receipts hold hashed subject keys;
 *  - the segment-entry snapshots: the members of a watched segment at the last
 *    pass, recomputed by the next one;
 *  - the retention watermark: operational state.
 */
import { phasedPagedExporter } from '../../host/featureDataExport.js';
import { exportEventSchemasPage } from './eventSchemaService.js';
import { exportPurposeVocabPage } from './purposeVocabService.js';
import { exportCollectedEventsPage } from './visitorEventIndex.js';

export const exportCdpDataPage = phasedPagedExporter((tenantId) => [
  { section: 'eventSchemas', page: (a, n) => exportEventSchemasPage(tenantId, a, n) },
  { section: 'purposeVocabulary', page: (a) => exportPurposeVocabPage(tenantId, a) },
  { section: 'collectedEvents', page: (a, n) => exportCollectedEventsPage(tenantId, a, n) },
]);
