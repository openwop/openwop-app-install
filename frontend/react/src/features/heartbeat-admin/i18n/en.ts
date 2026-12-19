/**
 * `heartbeat-admin` namespace — the Heartbeat settings page (ADR 0318), the superadmin control over the autonomous work loop.
 * Moved out of `settings` with the page in core-shrink W1b (ADR 1241), so a
 * distribution without the `operator-console` grouping ships none of it.
 */
export const messages = {
  hbLoadFailedTitle: 'Could not load the heartbeat settings',
  hbRetry: 'Try again',
  hbLoadFailedBody: 'This is a failed read, not a configuration — the form is withheld so a stored cadence cannot be overwritten with defaults.',
  hbEyebrow: 'Admin',
  hbTitle: 'Heartbeat',
  hbLede: 'The autonomous work loop checks each agent’s board on a cadence and proposes work for approval. Turn it on host-wide, set how long it runs, and tune the cadence and run budget — no redeploy.',
  hbStatusLabel: 'Autonomous work loop',
  hbStatusHelp: 'Off is a hard stop — no agent runs autonomous checks. On applies the cadence below to every agent (an agent’s own cadence still wins). It never auto-executes: work is always proposed for approval.',
  hbStatusOn: 'On',
  hbStatusOff: 'Off',
  hbCadenceLabel: 'Check cadence',
  hbCadenceHelp: 'How often an agent without its own cadence is checked while the loop is on.',
  hbCadenceOption: 'Every {{count}} min',
  hbDurationLabel: 'Run for',
  hbDurationHelp: 'Automatically turn the loop back off after this long — a safety limit so it never runs unattended indefinitely.',
  hbDurationKeep: 'Keep the current window',
  hbDurationIndef: 'Until I turn it off',
  hbDurationHours: '{{count}}h',
  hbBudgetLabel: 'Run budget',
  hbBudgetHelp: 'Max autonomous runs per workspace per hour. Blank uses the deployment default; 0 means unlimited.',
  hbBudgetPlaceholder: 'Deployment default',
  hbBudgetInvalid: 'Run budget must be a whole number (0 or more), or blank.',
  hbSave: 'Save settings',
  hbSaving: 'Saving…',
  hbSaved: 'Heartbeat settings saved.',
  hbBannerInherit: 'No host-wide override saved — the loop follows the deployment default. Save below to control it here.',
  hbBannerOn: 'On — checking every {{cadence}} min.',
  hbBannerOnWindow: 'Auto-disables in {{remaining}}.',
  hbBannerOnIndef: 'Running until turned off.',
  hbBannerOff: 'Off — no autonomous checks.',
  hbBannerAutoDisabled: 'Auto-disabled — the run window elapsed. Turn it back on to resume.',
} as const;
