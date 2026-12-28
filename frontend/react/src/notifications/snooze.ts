/**
 * ADR 1384 — when a snoozed request comes back. Pure, in the reader's own time zone.
 */
export type SnoozeChoice = 'hours' | 'tomorrow' | 'nextWeek';
export const SNOOZE_CHOICES: readonly SnoozeChoice[] = ['hours', 'tomorrow', 'nextWeek'];

const MORNING = 8;

/** Three hours from now, tomorrow at 08:00, or next Monday at 08:00. */
export function snoozeUntil(choice: SnoozeChoice, now: Date = new Date()): Date {
  if (choice === 'hours') return new Date(now.getTime() + 3 * 3_600_000);
  const days = choice === 'tomorrow' ? 1 : (8 - now.getDay()) % 7 || 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, MORNING);
}
