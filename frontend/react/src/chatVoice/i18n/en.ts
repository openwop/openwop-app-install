/**
 * `chatVoice` — the live voice copy, split out of the eager `chat` area catalog so it
 * loads with its lazily-imported surface instead of on first paint (the `i18n` chunk sat
 * at its budget; check-bundle-budget.mjs names this split as the step instead of a raise).
 * Read ONLY by the surface files `namespaceSplit.test.ts` lists for this namespace, each
 * through `useTranslation(['chat', 'chatVoice'])`, which suspends until this catalog loads.
 * Keys keep their names from `chat`.
 */
export const messages = {
  voiceRtOnbGetKey: 'Get a key',
  voiceRtOnbTitle: "Talk to the AI in real time",
  voiceRtOnbBody: "Real-time voice is a natural spoken conversation — you talk, the assistant talks back, and you can interrupt. It uses a real-time AI provider with your own API key (BYOK); your key stays on the server and is never shared.",
  voiceRtOnbProviders: "Choose a provider",
  voiceRtOnbOpenai: "OpenAI Realtime — low-latency voice over WebRTC.",
  voiceRtOnbGemini: "Gemini Live — Google’s live voice over WebSocket.",
  voiceRtOnbHow: "To turn it on",
  voiceRtOnbStep1: "Add your provider API key on the Keys page.",
  voiceRtOnbStep2: "Choose the provider + key under “Real-time voice”.",
  voiceRtOnbSetup: "Set it up",
  voiceRtOnbLater: "Use recorded voice for now",

  voiceContextCollapsed: 'Voice started without your assistant’s context — replies may be generic.',
  voiceApprovalTitle: 'Approve this action?',
  voicePickerTitle: 'Who do you want to talk to?',
  voicePickerLede: 'A voice conversation works best with one of your agents — it brings its role, memories, workflows, and tools. You can also use the general workspace assistant.',
  voicePickerNoneTitle: 'No agents yet',
  voicePickerNoneBody: 'Create an agent to give voice conversations a role, memories, and tools — or continue with the workspace assistant.',
  voicePickerGeneric: 'Use the workspace assistant',
  voicePickerBoardsLabel: 'Boards of advisors',
} as const;
