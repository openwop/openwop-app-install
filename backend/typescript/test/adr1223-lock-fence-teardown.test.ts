/**
 * ADR 1223 D5/N1 — tenant teardown reaches the stamped lock rows, and a write
 * into an erased tenant fails closed. SQLite (`memory://`), in the gate; the
 * same case runs on real Postgres in
 * `adr1223-lock-fence-two-process-postgres-live.test.ts`. Case and sabotage:
 * `test/support/lockFenceTeardownCase.ts`.
 */
import { openStorage } from '../src/storage/index.js';
import { registerTeardownCase } from './support/lockFenceTeardownCase.js';

registerTeardownCase('sqlite', () => openStorage('memory://'));
