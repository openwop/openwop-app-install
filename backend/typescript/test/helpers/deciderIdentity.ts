/**
 * ADR 1355 — the identity a test's decider presents. A plain id with nothing else
 * known about it, which is what a service-level test means by "u-admin-2 decides".
 * A test about one person's SEVERAL ids goes through a real request instead.
 */
import { mintDeciderIdentity, type DeciderIdentity } from '../../src/host/approvalIdentity.js';

export const actor = (ref: string): DeciderIdentity => mintDeciderIdentity({ ref, grantIds: [ref] });
