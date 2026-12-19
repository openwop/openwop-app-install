/**
 * ADR 1241 Q5 — the consent feature's eraser-only entry.
 *
 * Consent left core in Wave 2 (ADR 1241 P5, W2d1). A distribution that once
 * deployed consent and later drops it still holds consent records, topic
 * opt-outs and per-client channel grants, and the erasure tombstone is what
 * keeps an erased subject from being written back. So its subject erasers and
 * exporters must keep shipping. The generated distribution registry imports
 * this module (and nothing else of the feature: no routes, toggle or UI) and
 * calls `registerSubjectData()`. `feature.ts` calls the same function when the
 * feature is composed; every registration in it is idempotent.
 */
import { registerConsentErasure } from './erasure.js';
import { registerTopicOptOutLifecycle } from './topicOptOuts.js';
import { registerClientChannelConsentLifecycle } from './clientChannelConsent.js';

export function registerSubjectData(): void {
  // ADR 0657 D1 — the consent eraser on the host fan-out, toggle-independent (the
  // ADR 0655 D1 precedent): every ADR 0381-resolved key gets the record deleted AND
  // the tombstone written, from BOTH erase doors.
  registerConsentErasure();
  registerTopicOptOutLifecycle(); // ADR 0905 D7 — topic opt-outs: eraser + merge union
  registerClientChannelConsentLifecycle(); // ADR 0955 Q7 — per-client SMS grants: eraser + merge (false wins)
}
