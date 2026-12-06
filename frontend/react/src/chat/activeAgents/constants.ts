/**
 * Active-agents shared constants — the default OpenWOP Assistant sentinel.
 *
 * Relocated here (ADR 0043 — legacy-drawer retirement) from the deleted
 * `ActiveAgentsPanel.tsx` so the sentinel survives that panel's removal. Every
 * consumer of the active-agents state agrees on this id rather than hard-coding
 * the string: the hook (`useActiveAgents`), the chat shell (`ChatSidebar`), and
 * the Conversations rail.
 */

import i18n from '../../i18n/index.js';
import { brand } from '../../brand/brand.js';
import { STOCK_OPENWOP_IDENTITY } from '../../brand/defaults.js';
import type { ActiveAgentRow } from './types.js';

/** The sentinel id for the default OpenWOP Assistant — the always-present,
 *  non-removable first voice in any chat. */
export const DEFAULT_ASSISTANT_ID = '__default_assistant__';

/**
 * The default assistant's subline (ISS-026). A white-label build that names its
 * assistant (`VITE_BRAND_ASSISTANT_NAME`, or the runtime identity) shows that
 * name as written; the stock build keeps the translated "OpenWOP Assistant".
 * An adopter's chat used to say "OpenWOP Assistant" whatever it was named.
 * Compared with the STOCK identity, never `BRAND_DEFAULTS` (a fork rewrites it).
 */
export function defaultAssistantPersona(): string {
  const name = brand.assistantName.trim();
  return name && name !== STOCK_OPENWOP_IDENTITY.assistantName ? name : i18n.t('chat:defaultAssistantPersona');
}

/** The synthesized lineup row for the default assistant (never persisted).
 *  `persona` is read on each access, so a runtime brand override or a locale
 *  change shows on the next render; it is a display string only (the stable
 *  id is `agentId`). */
export const DEFAULT_ASSISTANT_ROW: ActiveAgentRow = {
  agentId: DEFAULT_ASSISTANT_ID,
  get persona(): string { return defaultAssistantPersona(); },
  slug: 'assistant',
  modelClass: 'chat',
  addedAt: '',
};
