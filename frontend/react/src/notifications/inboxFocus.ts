/**
 * The card that takes focus when `id`'s card leaves the list (archived, or approved and archived):
 * the next one, which shifts into its slot, else the one before. The card under the pressed button
 * unmounts, so without this focus falls to <body> (WCAG 2.4.3).
 */
export function neighbourOf<T extends { notificationId: string }>(visible: readonly T[], id: string): T | undefined {
  const i = visible.findIndex((x) => x.notificationId === id);
  return i < 0 ? undefined : visible[i + 1] ?? visible[i - 1];
}
