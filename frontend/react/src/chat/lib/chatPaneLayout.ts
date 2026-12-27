/**
 * ADR 1267 CHAT-7 (owner decision 2026-12-22) — the chat's layout by window
 * width, on the Material 3 window size classes (ADR 1350):
 *
 *   under 840px (compact and medium)  the chat opens full screen
 *   840px and up (expanded, large)    the chat opens as a side pane beside the page
 *
 * One rule for every chat surface: the pocket (`ChatPocket`) and the chat
 * page's own panes (the left rail and the Workbench in `ChatSidebar` and
 * `TabChatDeck`). The CSS side (`.chat-pocket` in global.css) uses the same
 * 839 / 840 pair, which `scripts/check-breakpoints.mjs` allows as the Material 3
 * expanded class. A breakpoint, never a measurement loop.
 *
 * The chat column keeps a usable width (ADR 1267 CHAT-7 amendment, 2026-12-23).
 * At 840 the chat page's own side panes (the 320px conversations rail and the
 * 440px Workbench) docked beside the thread left it about 250px wide. So from
 * 840 up to 1199 (the M3 expanded class) those panes OVERLAY the thread as a
 * drawer instead of docking, and the rail starts closed (the header's rail
 * toggle opens it); at 1200 and up (large) they dock as before. That keeps at
 * least CHAT_MIN_COLUMN_WIDTH of thread beside the app's navigation at 840.
 */
import { useMediaQuery } from '../../ui/useMediaQuery.js';

/** The first width at which the chat sits beside the page (M3 expanded). */
export const CHAT_PANE_MIN_WIDTH = 840;

/** Matches when the chat opens full screen: `840 - 1`, the governed complement. */
export const CHAT_FULL_SCREEN_QUERY = '(max-width: 839px)';

/** The first width at which the chat page's side panes dock beside the thread
 *  (M3 large). Below it they overlay the thread. */
export const CHAT_DOCKED_PANES_MIN_WIDTH = 1200;

/** Matches while the side panes overlay the thread: `1200 - 1`. */
export const CHAT_OVERLAY_PANES_QUERY = '(max-width: 1199px)';

/** The narrowest thread column the layout is built to keep (M3 list-detail:
 *  the detail pane stays usable). Documentation for the rule, read by its test. */
export const CHAT_MIN_COLUMN_WIDTH = 360;

export type ChatPanes = 'overlay' | 'docked';

export function chatPanesForWidth(width: number): ChatPanes {
  return width < CHAT_DOCKED_PANES_MIN_WIDTH ? 'overlay' : 'docked';
}

/** True while the side panes overlay the thread (under 1200px). A one-off read
 *  for initial state; jsdom has no matchMedia, so tests get docked panes. */
export function chatPanesOverlayNow(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia(CHAT_OVERLAY_PANES_QUERY).matches;
}

/** The live form of `chatPanesOverlayNow`. */
export function useChatPanesOverlay(): boolean {
  return useMediaQuery(CHAT_OVERLAY_PANES_QUERY);
}

export type ChatLayout = 'full-screen' | 'pane';

export function chatLayoutForWidth(width: number): ChatLayout {
  return width < CHAT_PANE_MIN_WIDTH ? 'full-screen' : 'pane';
}

/** True while the window is under 840px. jsdom has no matchMedia, so tests get
 *  the pane unless they stub it. */
export function useChatFullScreen(): boolean {
  return useMediaQuery(CHAT_FULL_SCREEN_QUERY);
}
