/**
 * The chat's public entry point for features and adopters (ADR 1040 D5, built by
 * ADR 1213 D5). A feature that puts the ONE chat on its own surface imports from
 * here, not from the chat's internals:
 *
 *  - `EmbeddedChatPanel` — the chat inside a feature surface (ADR 0073);
 *  - `AgentChatPage` — a full-height page for one agent's conversations, LAZY so
 *    a feature that never mounts it pays nothing for it.
 */
import { lazy } from 'react';

export { EmbeddedChatPanel } from './EmbeddedChatPanel.js';
export type { EmbedBeforeSend, EmbedToolActivity, EmptyStateActions, ToolLabels } from './EmbeddedChatPanel.js';
export type { AgentChatPageProps } from './AgentChatPage.js';

export const AgentChatPage = lazy(() => import('./AgentChatPage.js').then((m) => ({ default: m.AgentChatPage })));
