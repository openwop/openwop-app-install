/**
 * ADR 1217 D5 (P3) — the boot half of scripts/draft-collection-declarations.mjs,
 * run by the tsx CLI. Boots the app in memory (as the data-catalog test does),
 * then writes the draft of every undeclared collection. Never imports the draft.
 */
import { createApp } from '../index.js';
import { buildDataCatalog } from '../host/dataCatalog.js';
import { writeDraft } from '../../scripts/draft-collection-declarations.mjs';

async function main(): Promise<void> {
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'draft-declarations', serviceVersion: '0.0.0', enableConsoleTracer: false });
  const { file, drafted } = writeDraft(buildDataCatalog().entries);
  if (file === null) {
    console.log('draft-collection-declarations: every registered collection is declared; nothing to draft.');
    return;
  }
  console.log(`draft-collection-declarations: ${drafted} undeclared collection(s) drafted in ${file}`);
  console.log('Not imported. Review every REVIEW: field, remove the markers, then rename it to collectionDeclarations.ts.');
}

main().then(() => process.exit(0), (err: unknown) => {
  console.error(`draft-collection-declarations: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
