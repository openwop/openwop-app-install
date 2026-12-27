/**
 * Which models a chat turn really called, in order.
 *
 * `chat_turn_started` and the `agent.model` stamp name the model CHOSEN before the
 * turn. A turn can call another one: when the model a router or a class rule chose
 * cannot serve the key, the turn runs once more on the conversation's own model. A
 * failure that named only one of them sent people to the wrong setting, so every
 * failure and its log line carry this list instead.
 *
 * Ids only (`provider/model`). Never fill it for the managed tier: its underlying
 * model is deliberately never exposed.
 */
export type NoteModelCall = (provider: string, model: string) => void;

export interface ModelCallLog {
  note: NoteModelCall;
  /** Live: the same array keeps growing while the turn runs. A retry of the same
   *  model is not listed twice. */
  readonly called: readonly string[];
}

export function createModelCallLog(): ModelCallLog {
  const called: string[] = [];
  return {
    called,
    note: (provider, model) => {
      const id = `${provider}/${model}`;
      if (called[called.length - 1] !== id) called.push(id);
    },
  };
}

/** ` (google/a)`, or ` (google/a, then google/b)` after a fallback; empty when no
 *  model was called (the turn failed before any call). */
export function modelsCalledSuffix(called: readonly string[]): string {
  return called.length > 0 ? ` (${called.join(', then ')})` : '';
}
