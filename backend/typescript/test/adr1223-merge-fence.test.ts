/**
 * ADR 1223 P3 — the CRM merge opts in to the fence: the merge-level cases (D7,
 * third and fourth) on `memory://` (SQLite), in the gate. The same cases run on
 * a real Postgres in `adr1223-lock-fence-two-process-postgres-live.test.ts`.
 * Cases and sabotage: `test/support/lockFenceMergeCases.ts`.
 */
import { openStorage } from '../src/storage/index.js';
import { registerMergeFenceCases } from './support/lockFenceMergeCases.js';

registerMergeFenceCases('sqlite', () => openStorage('memory://'));
