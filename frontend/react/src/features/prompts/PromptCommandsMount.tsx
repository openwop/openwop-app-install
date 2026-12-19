/**
 * ADR 0993 D1 — the prompt library as `/p-<slug>` chat commands, for BOTH chat shells.
 * Core-shrink W2 (ADR 1241): this effect lived in `chat/ChatTab.tsx`; it is now this
 * feature's `chatMounts` contribution, so the chat registers the commands only while
 * the `prompts` toggle is on, and a build without the feature has no commands at all.
 *
 * Behaviour is the ChatTab effect's: a mount or an identity change always re-reads;
 * a tab that becomes visible again re-reads when the last read is over a minute old
 * (`promptCommands.ts` skips younger reads). New: unmounting (the toggle turned off)
 * removes the commands it registered.
 */
import { useEffect } from 'react';
import { useAuth } from '../../auth/useAuth.js';
import { clearPromptCommands, registerWorkspacePromptCommands } from './promptCommands.js';

export function PromptCommandsMount(): null {
  const { user } = useAuth();
  useEffect(() => {
    const load = (force: boolean) => { void registerWorkspacePromptCommands({ force }); };
    load(true);
    const onVis = () => { if (document.visibilityState === 'visible') load(false); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      clearPromptCommands();
    };
  }, [user?.uid]);
  return null;
}
